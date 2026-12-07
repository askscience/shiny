//! The `spreadsheets` table, for the routes and the tools alike: a row
//! holds a whole workbook (`workbook` JSON); the older single-sheet columns
//! (`cells`, `col_widths`, `rows`, `cols`) are kept in step with the first
//! sheet, and read when a row has no workbook yet.

use sqlx::SqlitePool;

use shiny_plugin_sdk::errors::AppError;

use crate::workbook::Workbook;

pub struct Stored {
    pub id: String,
    pub title: String,
    pub workbook: Workbook,
    pub updated_at: String,
}

type Row = (String, String, String, String, i64, i64, String);

pub async fn load(pool: &SqlitePool, user: &str, id: &str) -> Result<Option<Stored>, AppError> {
    let row: Option<Row> = sqlx::query_as(
        "SELECT title, workbook, cells, col_widths, rows, cols, updated_at FROM spreadsheets WHERE id = ?1 AND user_id = ?2",
    )
    .bind(id)
    .bind(user)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(title, wb, cells, widths, rows, cols, updated_at)| Stored {
        id: id.to_string(),
        title,
        workbook: Workbook::load(&wb, &cells, &widths, rows, cols),
        updated_at,
    }))
}

/// The older columns, mirrored from the first sheet.
fn legacy_columns(wb: &Workbook) -> (String, String, i64, i64) {
    let first = &wb.sheets[0];
    (
        serde_json::to_string(&first.cells).unwrap_or_else(|_| "{}".into()),
        serde_json::to_string(&first.col_widths).unwrap_or_else(|_| "{}".into()),
        first.rows as i64,
        first.cols as i64,
    )
}

pub async fn save(pool: &SqlitePool, user: &str, id: &str, title: &str, wb: &Workbook) -> Result<bool, AppError> {
    let (cells, widths, rows, cols) = legacy_columns(wb);
    let done = sqlx::query(
        "UPDATE spreadsheets SET title = ?1, workbook = ?2, cells = ?3, col_widths = ?4, rows = ?5, cols = ?6, \
         updated_at = datetime('now') WHERE id = ?7 AND user_id = ?8",
    )
    .bind(title)
    .bind(wb.to_json())
    .bind(cells)
    .bind(widths)
    .bind(rows)
    .bind(cols)
    .bind(id)
    .bind(user)
    .execute(pool)
    .await?;
    let saved = done.rows_affected() > 0;
    if saved {
        crate::search::changed(user, id, title, wb);
    }
    Ok(saved)
}

pub async fn insert(pool: &SqlitePool, user: &str, title: &str, wb: &Workbook) -> Result<String, AppError> {
    let id = uuid::Uuid::new_v4().to_string();
    let (cells, widths, rows, cols) = legacy_columns(wb);
    sqlx::query(
        "INSERT INTO spreadsheets (id, user_id, title, cells, col_widths, rows, cols, workbook, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, datetime('now'), datetime('now'))",
    )
    .bind(&id)
    .bind(user)
    .bind(title)
    .bind(cells)
    .bind(widths)
    .bind(rows)
    .bind(cols)
    .bind(wb.to_json())
    .execute(pool)
    .await?;
    crate::search::changed(user, &id, title, wb);
    Ok(id)
}

pub async fn list(pool: &SqlitePool, user: &str, limit: i64) -> Result<Vec<(String, String, i64, i64, String)>, AppError> {
    Ok(sqlx::query_as(
        "SELECT id, title, rows, cols, updated_at FROM spreadsheets WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT ?2",
    )
    .bind(user)
    .bind(limit)
    .fetch_all(pool)
    .await?)
}

pub async fn delete(pool: &SqlitePool, user: &str, id: &str) -> Result<bool, AppError> {
    let done = sqlx::query("DELETE FROM spreadsheets WHERE id = ?1 AND user_id = ?2")
        .bind(id)
        .bind(user)
        .execute(pool)
        .await?;
    let deleted = done.rows_affected() > 0;
    if deleted {
        crate::search::gone(user, id);
    }
    Ok(deleted)
}

/// What kind of spreadsheet file the bytes are: `xlsx`, `ods`, or None.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    if archive.by_name("xl/workbook.xml").is_ok() {
        return Some("xlsx");
    }
    if archive.by_name("content.xml").is_ok() {
        return Some("ods");
    }
    None
}

/// Read a spreadsheet file (`.xlsx` or `.ods`) into a workbook.
pub fn import_bytes(bytes: &[u8]) -> Result<Workbook, AppError> {
    let wb = match sniff(bytes) {
        Some("xlsx") => crate::xlsx::import(bytes),
        Some(_) => crate::ods_io::import(bytes),
        None => Err("not an .xlsx or .ods file".into()),
    };
    wb.map_err(|e| AppError::BadRequest(format!("Import failed: {e}")))
}

/// A CSV text as a one-sheet workbook (`;` files are decimal-comma).
pub fn import_csv(text: &str, name: &str) -> Workbook {
    let first = text.lines().next().unwrap_or("");
    let (mut commas, mut semis, mut quoted) = (0, 0, false);
    for c in first.chars() {
        match c {
            '"' => quoted = !quoted,
            ',' if !quoted => commas += 1,
            ';' if !quoted => semis += 1,
            _ => {}
        }
    }
    let delim = if semis > commas { ';' } else { ',' };
    let mut sheet = crate::workbook::Sheet::named(name);
    let (mut row, mut col) = (1u32, 0u32);
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    let push = |row: u32, col: u32, field: &mut String, sheet: &mut crate::workbook::Sheet| {
        let v = std::mem::take(field);
        let v = v.trim();
        if !v.is_empty() && row <= crate::engine::MAX_ROWS && col < crate::engine::MAX_COLS && sheet.cells.len() < crate::workbook::MAX_CELLS {
            // Decimal-comma numbers in a `;` file read as numbers.
            let stored = if delim == ';' && v.contains(',') && !v.contains('.') && v.replace(',', ".").parse::<f64>().is_ok() {
                v.replace(',', ".")
            } else {
                v.to_string()
            };
            sheet.cells.insert(crate::engine::ref_name(crate::engine::Pos { row, col }), stored);
        }
    };
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    quoted = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            quoted = true;
        } else if c == delim {
            push(row, col, &mut field, &mut sheet);
            col += 1;
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            push(row, col, &mut field, &mut sheet);
            row += 1;
            col = 0;
        } else {
            field.push(c);
        }
    }
    push(row, col, &mut field, &mut sheet);
    sheet.fit();
    Workbook { sheets: vec![sheet], active: 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_reads_both_delimiters() {
        let wb = import_csv("Nome;Importo\nPane;2,50\n\"a;b\";3\n", "Spesa");
        let s = &wb.sheets[0];
        assert_eq!(s.name, "Spesa");
        assert_eq!(s.cells["B2"], "2.50");
        assert_eq!(s.cells["A3"], "a;b");
        let wb = import_csv("name,amount\r\nbread,2.5", "x");
        assert_eq!(wb.sheets[0].cells["B2"], "2.5");
    }

    #[test]
    fn files_are_told_apart() {
        let wb = Workbook::default();
        assert_eq!(sniff(&crate::xlsx::export(&wb).unwrap()), Some("xlsx"));
        assert_eq!(sniff(&crate::ods_io::export(&wb).unwrap()), Some("ods"));
        assert_eq!(sniff(b"hello"), None);
    }
}
