//! Where emergency vehicles carry their beacons. Shared by the model
//! recipes (`models.rs`, which draw them) and the traffic (`traffic.rs`,
//! which flashes them), so both agree on the place.

use crate::voxmesh::VOXEL;

/// How many voxels a car's design unit is.
pub const CAR_K: f32 = 1.25;
/// A car's width in design units.
pub const CAR_W: i32 = 36;

/// A beacon on an emergency vehicle's roof: its box in the car's design
/// units (`x0, y0, z0, x1, y1, z1`, `y` from the front), whether it is
/// blue (else red), and which half of the flashing it lights in.
pub type Beacon = ([i32; 6], bool, u8);

pub const POLICE_BEACONS: [Beacon; 2] = [
    ([9, 36, 34, 16, 41, 35], false, 0),
    ([19, 36, 34, 26, 41, 35], true, 1),
];
/// Ambulances and fire engines: two blue lamps over the cab.
pub const CAB_BEACONS: [Beacon; 2] = [
    ([4, 13, 34, 9, 16, 35], true, 0),
    ([26, 13, 34, 31, 16, 35], true, 1),
];

/// A vehicle's beacons and its length in design units; none for most.
pub fn beacons(model: &str) -> (&'static [Beacon], i32) {
    match model {
        "car_police" => (&POLICE_BEACONS, 72),
        "car_ambulance" => (&CAB_BEACONS, 72),
        "car_fire" => (&CAB_BEACONS, 104),
        _ => (&[], 72),
    }
}

/// A box in a car's design units, as its middle and size in metres in the
/// car's own space (the middle of its base at the origin, `-z` the front).
pub fn design_box(b: [i32; 6], length: i32) -> ([f32; 3], [f32; 3]) {
    let unit = CAR_K * VOXEL;
    let width = (CAR_W as f32 * CAR_K).round() * VOXEL;
    let long = (length as f32 * CAR_K).round() * VOXEL;
    let low = [b[0] as f32 * unit, b[1] as f32 * unit, b[2] as f32 * unit];
    let high = [
        (b[3] + 1) as f32 * unit,
        (b[4] + 1) as f32 * unit,
        (b[5] + 1) as f32 * unit,
    ];
    (
        [
            (low[0] + high[0]) / 2.0 - width / 2.0,
            (low[2] + high[2]) / 2.0,
            (low[1] + high[1]) / 2.0 - long / 2.0,
        ],
        [high[0] - low[0], high[2] - low[2], high[1] - low[1]],
    )
}
