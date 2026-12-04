//! `RidePlugin`: the character's own bicycle and car. The player gets on
//! with `B` (bicycle) or `M` (car, "macchina"), or the page's buttons
//! (`hw_ride`), and off the same way; going through a door, or into the
//! wardrobe, is always on foot.
//!
//! The ride is drawn under the character (`car_sport`, red, open-topped, so
//! the driver shows; or a bicycle with a basket), its wheels turning with
//! the distance gone. How it moves, how fast and how wide it is to bump is
//! the character's own business (`player::Ride`).

use bevy::prelude::*;

use crate::control::Order;
pub use crate::player::Ride;
use crate::player::{Player, PlayerSet};
use crate::vox::VoxLibrary;

/// The player chose how to go about.
#[derive(Message, Clone, Copy, Debug)]
pub struct RideChosen(pub Ride);

/// The ride drawn under the character.
#[derive(Component)]
struct RideModel;

/// A wheel of the character's car (or bicycle), turning.
#[derive(Component)]
struct RideWheel {
    radius: f32,
}

pub struct RidePlugin;

impl Plugin for RidePlugin {
    fn build(&self, app: &mut App) {
        app.add_message::<RideChosen>()
            .add_systems(Update, (choose, keep_down).chain().after(PlayerSet));
    }
}

/// Where the car sits from its driver: the driver is on the left.
const CAR_FROM_DRIVER: Vec3 = Vec3::new(0.42, 0.0, -0.05);

fn choose(
    mut commands: Commands,
    library: Res<VoxLibrary>,
    mut orders: MessageReader<Order>,
    mut chosen: MessageReader<RideChosen>,
    mut players: Query<(Entity, &mut Player)>,
    models: Query<Entity, With<RideModel>>,
    inside: Res<crate::rooms::Inside>,
    wardrobe: Res<crate::bridge::Wardrobe>,
) {
    let Ok((entity, mut player)) = players.single_mut() else {
        return;
    };
    let mut want = None;
    for order in orders.read() {
        want = match order {
            Order::Bike => Some(if player.ride == Ride::Bike {
                Ride::Walk
            } else {
                Ride::Bike
            }),
            Order::Car => Some(if player.ride == Ride::Car {
                Ride::Walk
            } else {
                Ride::Car
            }),
            _ => want,
        };
    }
    for choice in chosen.read() {
        want = Some(choice.0);
    }
    // Indoors and in the studio, always on foot.
    if inside.0.is_some() || wardrobe.0 {
        want = (player.ride != Ride::Walk).then_some(Ride::Walk);
    }
    let Some(ride) = want else { return };
    if ride == player.ride && !models.is_empty() == (ride != Ride::Walk) {
        return;
    }
    player.ride = ride;
    for model in &models {
        commands.entity(model).despawn();
    }
    let place = |name: &str, at: Vec3| library.place(name, at, 0);
    match ride {
        Ride::Walk => {}
        Ride::Bike => {
            commands.entity(entity).with_children(|rider| {
                rider
                    .spawn((RideModel, Transform::default(), Visibility::default()))
                    .with_children(|bike| {
                        let mut frame = bike.spawn(place("bike_b", Vec3::new(0.0, 0.0, 0.18)));
                        if let Some(lamp) = library.glow_child("bike_b") {
                            frame.with_child(lamp);
                        }
                    });
            });
        }
        Ride::Car => {
            let shape = crate::traffic::car_shape("car_sport");
            commands.entity(entity).with_children(|driver| {
                driver
                    .spawn((
                        RideModel,
                        Transform::from_translation(CAR_FROM_DRIVER),
                        Visibility::default(),
                    ))
                    .with_children(|car| {
                        let mut body = car.spawn(place("car_sport", Vec3::ZERO));
                        if let Some(lights) = library.glow_child("car_sport") {
                            body.with_child(lights);
                        }
                        for z in shape.axles {
                            for x in [-0.775, 0.775] {
                                car.spawn((
                                    RideWheel { radius: 0.325 },
                                    Transform::from_xyz(x, 0.325, z),
                                    Visibility::default(),
                                ))
                                .with_children(|wheel| {
                                    wheel.spawn(place("car_wheel", Vec3::new(0.0, -0.325, 0.0)));
                                });
                            }
                        }
                    });
            });
        }
    }
}

/// The figure is lifted onto the saddle or lowered into the seat; the ride
/// stays on the ground, and its wheels turn.
fn keep_down(
    players: Query<(&Player, &Transform), Without<RideModel>>,
    mut models: Query<&mut Transform, (With<RideModel>, Without<Player>, Without<RideWheel>)>,
    mut wheels: Query<(&RideWheel, &mut Transform), (Without<RideModel>, Without<Player>)>,
) {
    let Ok((player, root)) = players.single() else {
        return;
    };
    for mut model in &mut models {
        model.translation.y = -root.translation.y;
    }
    for (wheel, mut transform) in &mut wheels {
        transform.rotation = Quat::from_rotation_x(-player.travelled / wheel.radius);
    }
}
