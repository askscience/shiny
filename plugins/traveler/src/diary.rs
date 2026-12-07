//! Diary generation for the traveler plugin — writes a markdown diary entry
//! for a date from GPS locations + trips, via Ollama. Mirrors core's
//! `DiaryGenerator` (which stays for core REST/cron paths).

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::services::PluginCtx;

use crate::models::{DiaryEntry, Location, Trip};
use crate::osm::haversine_km;

pub async fn generate_for_date(
    ctx: &PluginCtx,
    traveler_id: &str,
    date: &str,
) -> Result<DiaryEntry, AppError> {
    // The date arrives from the LLM's tool params — accept only a real
    // YYYY-MM-DD calendar date (it is also an SQL bind below).
    if chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
        return Err(AppError::BadRequest(format!(
            "Invalid date '{date}': expected YYYY-MM-DD"
        )));
    }
    let locations = sqlx::query_as::<_, Location>(
        "SELECT * FROM locations WHERE traveler_id = ?1 AND date(timestamp) = ?2 ORDER BY timestamp ASC",
    )
    .bind(traveler_id)
    .bind(date)
    .fetch_all(ctx.pool().await)
    .await?;

    let trips = sqlx::query_as::<_, Trip>(
        "SELECT * FROM trips WHERE traveler_id = ?1 ORDER BY created_at DESC",
    )
    .bind(traveler_id)
    .fetch_all(ctx.pool().await)
    .await?;

    let active_trip = trips.iter().find(|t| {
        t.start_time.as_deref().map(|s| s.starts_with(date)).unwrap_or(false)
    });

    let trip_id = active_trip.map(|t| t.id.clone());
    let trip_name = active_trip.map(|t| t.name.as_str()).unwrap_or("Unknown trip");

    let location_summary = build_location_summary(&locations).await;

    let prompt = format!(
        "Generate a travel diary entry for {date}. \
         The format must be a markdown list. Each list item should be: \
         - **Place name** (lat, lon): description\n\n\
         Location data for this date:\n{locations}\n\n\
         Trip name: {trip_name}\n\n\
         Important rules:\n\
         1. Write in first person\n\
         2. Each line must be a list item starting with '- '\n\
         3. Include coordinates where available\n\
         4. Estimate activities based on time spent at locations\n\
         5. Add a total distance estimate at the end\n\
         6. End with *Total distance: X km. Weather: N/A.*",
        date = date,
        locations = location_summary,
        trip_name = trip_name,
    );

    let content = ctx
        .ollama()
        .await
        .generate(
            &prompt,
            Some("You are a travel diary writer. Generate concise, factual diary entries in markdown list format."),
            None,
        )
        .await?;

    let title = format!("Travel Diary - {}", date);

    let entry = DiaryEntry::new(
        traveler_id.to_string(),
        trip_id,
        date.to_string(),
        content.clone(),
        true,
    );

    sqlx::query(
        "INSERT INTO diary_entries (id, traveler_id, trip_id, date, title, content_markdown, summary, auto_generated, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, datetime('now'))",
    )
    .bind(&entry.id)
    .bind(&entry.traveler_id)
    .bind(&entry.trip_id)
    .bind(&entry.date)
    .bind(&title)
    .bind(&entry.content_markdown)
    .bind(&content.chars().take(200).collect::<String>())
    .bind(entry.auto_generated)
    .execute(ctx.pool().await)
    .await?;

    let mut indexed = entry.clone();
    indexed.title = Some(title);
    indexed.created_at = Some(chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string());
    crate::search::diary_changed(traveler_id, &indexed);

    Ok(entry)
}

/// The ~100 m grid cell of a coordinate (three decimals of a degree).
fn geocode_cell(lat: f64, lon: f64) -> (i64, i64) {
    ((lat * 1000.0).round() as i64, (lon * 1000.0).round() as i64)
}

async fn build_location_summary(locations: &[Location]) -> String {
    if locations.is_empty() {
        return "No GPS data recorded for this date.".into();
    }

    let osm_client = crate::osm::OsmClient::new();
    let mut summary = String::new();
    let mut prev: Option<(f64, f64)> = None;
    let mut total_dist = 0.0;
    let mut places: std::collections::HashMap<(i64, i64), String> = std::collections::HashMap::new();

    for loc in locations {
        if let Some((pl, pn)) = prev {
            total_dist += haversine_km(pl, pn, loc.latitude, loc.longitude);
        }
        prev = Some((loc.latitude, loc.longitude));

        // One lookup per ~100 m cell: a day's track is mostly points a few
        // metres apart (parked, walking, at home), and each lookup costs a
        // request plus Nominatim's one-second pause.
        let cell = geocode_cell(loc.latitude, loc.longitude);
        let place = match places.get(&cell) {
            Some(known) => known.clone(),
            None => match osm_client.reverse_geocode(loc.latitude, loc.longitude).await {
                Ok(found) => {
                    places.insert(cell, found.display_name.clone());
                    found.display_name
                }
                // Not remembered: the next point of the cell asks again.
                Err(_) => format!("{}, {}", loc.latitude, loc.longitude),
            },
        };

        let time = loc.timestamp.as_deref().unwrap_or("unknown");
        let speed = loc
            .speed
            .map(|s| format!("{:.1} km/h", s * 3.6))
            .unwrap_or_else(|| "N/A".into());

        summary.push_str(&format!("- {} (at {}, speed: {})\n", place, time, speed));
    }

    summary.push_str(&format!("\nTotal distance traveled: {:.2} km", total_dist));
    summary
}

#[cfg(test)]
mod geocode_cell_tests {
    use super::geocode_cell;

    #[test]
    fn points_a_few_metres_apart_share_a_cell_and_distant_ones_do_not() {
        assert_eq!(geocode_cell(45.46420, 9.19000), geocode_cell(45.46431, 9.19012));
        assert_ne!(geocode_cell(45.4642, 9.1900), geocode_cell(45.4662, 9.1900));
        assert_ne!(geocode_cell(-0.0004, 0.0), geocode_cell(0.0006, 0.0));
    }
}
