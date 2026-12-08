# Happy Walk

A detective story in a procedural pastel voxel city, seen from behind the
character's shoulder. The character is the assistant of a detective who is
never seen: the player. Clients come to the office with small absurd crimes,
the suspects are found in their shops and homes, and the player questions
them in a real chat, where the user's language model plays each person.
Everyday life, nothing violent. The aim is cases worth solving and clips
worth sharing.

The character is moved with the keys, a joystick on a touch screen, or a tap
on the ground; nobody steers it by voice, and nobody in the game speaks out
loud. Speech is only for the chat: a microphone button writes down what the
player says, and only while it is on.

A **desktop widget**, "Play", shows the cases solved over a view of the
city and opens the game in one tap ([Desktop widget](#desktop-widget)).

The plugin is **not published**: `publish = false` in `plugin.toml` keeps it
out of the catalogue (`scripts/plugin-catalog.py`) until it has been played
on the real machine (see "Before it is published").

## How it looks

Screenshots of a release build (headless Chromium on the GPU, 2026-12-04),
in `docs/screenshots/`:

| | |
| --- | --- |
| ![A concert in a square in the evening](screenshots/concert.webp) | ![A march with a banner and placards](screenshots/march.webp) |
| A concert in a square, in the evening | A march walking down a street |
| ![An open-air cinema in a park at night](screenshots/cinema.webp) | ![A morning market in a square](screenshots/market.webp) |
| The open-air cinema in a park, at night | A morning market |
| ![A street musician by the fountain](screenshots/busker.webp) | ![A street at night, lamps lit](screenshots/night-street.webp) |
| A street musician by the fountain | Night: lit windows and lamp posts |
| ![Riding the bike at night](screenshots/bike-night.webp) | ![Driving the character's own car](screenshots/car.webp) |
| On the character's own bike | In the character's own car |
| ![An ambulance with its siren on](screenshots/ambulance.webp) | ![A fire engine with its siren on](screenshots/fire-engine.webp) |
| An ambulance going by with its siren on | A fire engine, ladder on the roof |
| ![The character's car left by the kerb](screenshots/parked-car.webp) | ![A car park](screenshots/car-park.webp) |
| The character's car, left by the kerb: the map shows it and home | A car park |
| ![The police at a crime scene](screenshots/police-at-scene.webp) | ![The police at a scene at night, beacons lighting the street](screenshots/police-night.webp) |
| The police at the scene: the officer can be questioned | The same at night: the beacons light the street |
| ![Talking to the officer after tapping them](screenshots/talk-officer.webp) | ![A zebra crossing with traffic lights](screenshots/crossing-lights.webp) |
| A tap on the officer: the character walks up, the chat opens | A zebra crossing with traffic lights, red for the cars |
| ![A street with bike lanes](screenshots/bike-lane.webp) | ![Traffic lights at night](screenshots/crossing-night.webp) |
| A street with bike lanes, a cyclist in one | The lights at night |
| ![A park round a pond, pigeons on the grass](screenshots/pond-park.webp) | ![On the footbridge over the pond, ducks and fish](screenshots/footbridge.webp) |
| A park round a pond: pigeons, a squirrel, the footbridge | On the footbridge: the mallard and her ducklings, the fish |

## How it is built

| Part | Where | What it is |
| --- | --- | --- |
| The game | `game/` | A Bevy app (its own Cargo workspace), built for the web. One Bevy plugin per module. |
| The page | `web/` | Hosts the game's canvas, the notebook, the wardrobe and the touch controls, and is the page side of the bridge (`host.js`). |
| The plugin process | `src/` | The game's way to the language model chosen in Settings (`/api/happywalk/*`). |

The plugin is `kind = "hybrid"`: the shell frames `web/index.html` in a
window, as it does for Oorbit's Godot export.

### Why the game runs in the window, as WebAssembly

LiteAura's desktop is a web page, and its engines are reached from there:
the speech recogniser runs in the browser, the microphone is the browser's,
the settings are per profile. A native Bevy window would sit outside the
desktop and would have to redo all of that. Built for the web, the game is a
window like any other and uses the host's engines as they are.

Consequences:

- **No threads.** A plugin window is not cross-origin isolated, so there is
  no `SharedArrayBuffer`: the build is single-threaded (Bevy's
  `multi_threaded` feature is off). "Never block a frame" is kept by making
  every call to the host asynchronous, not by threads: the model is an HTTP
  request, and dictation runs in the recogniser's own worker.
- **WebGL2**, the renderer the kiosk's web engine has.
- **No Bevy audio.** Bevy's audio is not built: the game says what is
  heard and the page synthesises it with WebAudio (see "Sounds").

### The engines are LiteAura's

Nothing is reimplemented, and the user's settings decide:

- **Language model:** the assistant's own choice in Settings → AI, read the
  way the core reads it (`src/brain.rs`): the user's OpenAI-compatible
  endpoint when one is set up (`ai.provider`, `ai.openai_base_url`,
  `ai.openai_model`, with the core's check on the address), otherwise the
  server's Ollama with the user's model (`ai.ollama_model`) or the server's
  default. There is no separate llama.cpp to run. It is off when the user
  turned AI off (`ai.enabled`).
- **Dictation for the chat:** Vosk, the shell's own build
  (`/vendor/vosk-browser/vosk.js`) with the model of the user's voice
  language (`/api/voice/models/vosk/<lang>.tar.gz`, fetched by the server
  the first time if it is missing). It listens to free speech, with no
  grammar, and only while the notebook's microphone button is on.

## The bridge

`game/src/bridge.rs` (`LiteAuraBridgePlugin`) and `web/host.js`
(`window.happywalkHost`) are the two sides. All of it is asynchronous.

| Flow | Game side | Page side |
| --- | --- | --- |
| Ask the model, get an answer | `Host::ask_brain(&BrainRequest)` → `BrainAnswered { id, answer }` | `happywalkHost.brain(id, json)` → `POST /api/happywalk/brain` → `hw_brain_answered(id, json, ms)` |
| The chat | the `Detective` message (`mystery.rs`) | `hw_chat(text)` from the notebook; `hw_typing(bool)` while the chat box has the keys |
| The controls | `Steer` and `TapTo` (`control.rs`) | `hw_steer(forward, turn)` from the joystick, `hw_tap(x, y)` from a tap on the canvas |
| The detective's moves | the `Detective` message | `hw_go(target)` (a suspect's door, or `-1` for the office), `hw_accuse(suspect)`, `hw_next_case()` |
| The notebook | `publish_case(json)` | `hw_case()`, read by the page a few times a second |

Also: `Host::save_clip()` → `happywalkHost.saveClip()` → `hw_clip_saved`;
`hw_status(json)` → the `HostStatus` resource (`lang`, and whether
dictation is on); the wardrobe's calls (`hw_look`, `hw_wardrobe`,
`hw_look_options`, `hw_city`). For tests the page has
`happywalkHost.chat(text)`, `go(target)`, `accuse(index)`, `place(x, z,
facing)`, and reads `state`, `case`, `render` and `traffic`.

The page's `hw_*` calls only push onto a queue; the `pump` system drains it at
the start of each frame (`First`) and turns it into Bevy messages.

### The brain route

`POST /api/happywalk/brain` takes `{persona, history, situation, lang}` and
answers `{answer: {action, say} | null, reason, model, ms}`:

- `persona` is who the model plays, written by the game: the client, or a
  suspect with their facts, their manner, what they know and what they hide.
  It is required: without one the answer is `no-persona`.
- `history` is the conversation so far, oldest first, as
  `[{from: "detective" | "them", text}]`.
- `situation` is what the detective says now (or, to open, what is
  happening: "you have just come into the office").

The model gets them as chat messages: the persona as the system prompt, then
the history as alternating user and assistant turns, then the situation. It
is asked for one JSON object with a reply of at most 70 words. On Ollama the
output is **constrained** to that shape (`format`, a JSON schema), with no
reasoning trace. An OpenAI-compatible endpoint is asked for JSON mode and
for no reasoning (`response_format`, `thinking`), with room in the token
limit for a model that reasons anyway; an endpoint that refuses those two
fields is asked again without them. Either way `src/brain.rs` then takes the
first object in the reply and trims it to 600 characters. (The route still
accepts an `allowed_actions` list, and keeps an action only if it was
offered; the game offers none.) No answer
(`reason`: `ai-off`, `no-persona`, `unavailable`, `late` after 20 s,
`malformed`) is a normal outcome: the chat then shows "Nessuna risposta:
controlla l'IA in Impostazioni" ("No answer: check the AI in Settings").
The game also gives up on its own after 25 s.

## The game so far

An endless city grown from a seed (`game/src/gen.rs`): lots of homes, shops,
villas, parks and squares along a grid of streets, in districts that change
slowly across the map. Everything is built of the same 4 cm cubes, the
character as much as the houses. The character is a small voxel figure in
separate parts that the player walks about, or rides about on its own bike
or in its own car (`game/src/player.rs`, `game/src/ride.rs`), followed by a
soft third-person camera (`game/src/camera.rs`), through a day of eight
minutes from morning to a night lit by windows and street lamps
(`game/src/sky.rs`). Now and then something goes on in town: a concert, a
market, a street musician, a film in the park, a march
(`game/src/events.rs`), and a map in the corner shows where to go
(`game/src/minimap.rs`, `web/minimap.js`). Some doors open onto rooms built on the spot
(`game/src/rooms.rs`), and a case is always in play (`game/src/mystery.rs`).

### The city

The city is a grid of **chunks**, one lot each (22 m) with the streets along
it. `gen::chunk(seed, coord)` is a pure function: the same seed gives the
same city everywhere, and nothing is stored.

- **Districts** (centre, residential, green) come from smooth noise four
  chunks wide. A district sets how likely each kind of lot is and which
  houses are built there, so walking across town the look changes.
- **Lots:** *homes* and *shops* (four buildings facing the streets, trees,
  benches and planters on the pavement), *villas* (four detached houses,
  each in its garden behind a hedge and a gate, with a lawn, a porch and a
  tree; mostly in the residential and green districts, never in the
  centre), *parks* (grass, trees on a loose grid, a fountain or flowers,
  benches), *ponds* (a park round a pond: see below), *squares* (a fountain, a newsstand, benches, planters) and
  *car parks* (two rows of six bays either side of an aisle, painted
  lines, cars in most bays, a pay machine and a P sign: one lot of homes
  or shops in eleven becomes one, outside the green district). Squares keep the middle of their front clear, and parks the middle of
  their back row, for a stage, stalls or a screen (`gen::EVENT_GROUND`,
  tested).
- **Places** have names the case can use: the bakery, the florist, the
  café, the greengrocer, the newsstand, the park, the square. A place is
  where to stand to be at it, on the street in front.
  `gen::nearest_place(seed, from, kind, reach)` finds one. Every house on a
  lot of homes is a place too (`PlaceKind::Home`, its front door), but not a
  public one: it is left out of `PlaceKind::ALL`.
- A lot's content is a list of `Prop`s (model, place, turn, solid or
  not). To add a kind of lot: add it to `LotKind`, give it a weight
  per district, write its layout.

`game/src/city.rs` keeps the chunks around the player on screen: those
within two chunks are spawned (nearest first, two a frame, all at once at
the start), those three away are dropped, and fog the colour of the sky
hides where the drawing stops. `Solids` answers "is there something here?"
anywhere: chunks on screen are remembered, any other is worked out from the
seed on the spot.

The seed is the town's name, chosen in the wardrobe (see below);
`?seed=<number>` in the address overrides it for tests (it is in the log). To see a seed's city
without running the game:

```sh
cd plugins/happywalk/game && cargo run --example map -- 2026
```

prints the lots and districts around the start and the nearest place of
each kind. `happywalkHost.place(x, z, facing)` puts the character somewhere
(tests and screenshots).

### Parks with a pond

One park in three outside the centre is a park round a pond
(`LotKind::Pond`). The pond is 9.6 by 5.6 m, sunk into the grass with a
stone rim and lily pads on the water; a flat wooden footbridge with
railings crosses it, its deck nearly flush with the paths so the character
walks over it. The water is two solids, one each side of the bridge
(`Chunk::solids`, for ground that is no prop). Trees, reeds at the corners
and two benches looking at the water. The map draws the water blue.

`game/src/park.rs` brings a pond to life when the character comes within
32 m, and drops it when it leaves: a sheet of see-through water, six
goldfish going round loops under it, a mallard paddling about her side of
the bridge with three ducklings in a line on her trail, a flock of
pigeons pecking on the grass in front that flies off when the character
comes within 2.6 m and lands again on the far side of the patch a few
seconds later, a squirrel running from tree to tree, and two gulls
circling overhead, banking, flapping their wings now and then and
gliding. The animals cast no shadows (too small to be worth the draw).
Tested: the fish stay in the water, the ducks keep clear of the rim and
the bridge, the pigeons fly off and land, every pond has a clear way over
and water either side.

### People and traffic

**Passers-by** (`game/src/npc.rs`) walk round the kerb of their lot, each at
its own pace, wait when the character is in the way, and stop with a little
hop when walked into or greeted (`H` waves; the nearest one within 7 m
hops). They never speak. Who lives on a lot, and what each looks like,
comes from the city's seed. They exist only in the nine chunks around the player.

They no longer walk through each other. Two coming face to face make room:
the one going clockwise steps 0.6 m in towards the buildings, or waits
there if a tree or a bench is in the way, and the other steps out towards
the kerb (further if the first could not step in). One catching up with a
slower walker keeps behind it. Which way to step is worked out from where
they would be on their line, so stepping aside does not undo itself. One in
three stops for a few seconds at a shop window it passes, looking in, and
one in three goes over the street at a zebra crossing it comes to (see
below), then walks on round the lot on the far side. `npc::walk` is a pure
step over all of them, tested for passing, keeping behind, crossing at the
green man and waiting for cars.

**Crossings, lights and bike lanes** (`game/src/crossings.rs`, from the
seed like the rest of the city). One block of street in three has a zebra
crossing halfway along, level with the middle of the lots. In the centre,
and in half the blocks elsewhere, it has traffic lights: a post on each
pavement before the crossing for the traffic on that side, with three
lamps for the cars and a small head for people on each side. All lights
keep a 16 s cycle (8 s green, 2 s yellow, 6 s red), each crossing at its
own moment; people may start across while the cars have red, with time to
reach the other side. The lit lamp is a box drawn over the model's dim one
(`beacons.rs` says where, for the model and the game), only on posts
within 34 m. No posts stand on the front of a square or a park, kept for
stages and stalls. A lit crossing has a stop line in each lane. One street
in four has a terracotta bike lane along both edges: cyclists ride in it
and cars keep 1 m from the middle instead of 1.5 m, so they pass the
cyclists without slowing.

**Cars and bikes** (`game/src/traffic.rs`). Cars come in nine kinds, with
rounded corners, door lines and handles, mirrors, lights, a grille and
plates: small hatchbacks in four colours, a yellow taxi with its roof sign,
delivery vans with a loaf of bread painted on the side, a candy-striped
ice-cream van with a cone on the roof, a white police car with its blue
light bar, a long black limousine, a low red sports car, a white ambulance
with a red band and crosses, and a long red fire engine with a ladder and a
hose reel. Each has a horn
of its own (BEEP!, PEEP PEEP!, HOOONK!, the ice-cream van's jingle, the
police siren's UIIII-UOOO!, the sports car's VROOM!). Their headlights glow at night.
The wheels are separate pieces that turn with the distance driven, and a
driver (a passer-by's look, slightly smaller) sits at the wheel, seen
through the open side windows. A cyclist is a person like the
passers-by (`figure.rs`), every one different, sat on a bicycle (frame,
saddle, handlebars, one with a basket), leaning over
the bars with its hands on the grips (its arms are separate pieces, aimed
from the shoulders). Its legs are a thigh and a shin each, solved every
frame so the foot stays on its pedal all the way round the crank and the
knee bends forward (`knee` and `pedal_at` in `traffic.rs`, tested over a
whole turn); the cranks turn with the pedals, about one turn every four
metres. `happywalkHost.traffic` lists where every vehicle is (tests and
screenshots). Vehicles keep to the right-hand lane, give
way at crossings (streets along `x` yield), and **always stop for the
character**: a vehicle slows as the gap closes and never moves into the box
around the player, so standing in a lane gets a hoot (its horn in a bubble,
at most every 6 seconds a vehicle), never a hit. Walking
down the middle line of a street is in nobody's lane. Six vehicles are kept
around the player, each new one arriving from beyond the fog.

**Sirens.** Two in five police cars, ambulances and fire engines come by
with the siren on (one at a time): faster (9.5 m/s), a little right of the
middle of the street, their beacons flashing in two halves (a double blink
each, red and blue on a police car, left and right on the others: lit boxes
drawn over the model's own beacons, `beacons.rs` says where they are for
both the model and the game), with "NI-NO NI-NO!" or "UIIII-UOOO!" written
over them every few seconds near the character. At night they also throw a
red and blue light on the street (one point light each, hidden by day).
Everything on the same street within 38 m pulls over towards the kerb
(0.95 m, two wheels on it: the streets are 5.2 m wide) and creeps along at
2 m/s until the siren has gone by, then moves back into its lane; at a
crossing the street along `z`, which normally has the way, gives it to the
siren, and the siren only waits for what is already in the crossing.
`happywalkHost.siren('car_fire')` sends one down the character's street,
for tests and screenshots, and `happywalkHost.traffic` marks it.

**At the crossings** the traffic stops with its nose at the stop line at
red, and at yellow when it has room to stop (more than 3 m), and goes on
at green. At any zebra it stops for anyone on the crossing, and anywhere
for anyone in the road; a siren goes through red lights but stops for
people (`Vehicle::crossings_gap`, tested).

`game/src/movers.rs` is how the two meet the rest: every frame each writes
the boxes of what it moves, and the player's step tests them after the
city's solids, so walking into a passer-by or the side of a car is a bump
like any other. While the character is in a room, passers-by and traffic
stand still where they were, and none arrive.

### What goes on in town

`game/src/events.rs`. The schedule is plain functions of the seed and the
day (`Daylight::day` counts them): the same town has the same happenings on
the same day, other ones the next.

| Happening | Where | When (time of day) | What is put up |
| --- | --- | --- | --- |
| Concert | a square, 28% of days | 0.58 to 0.90, from the pink evening into the night | a stage with a truss, spotlights and speakers; three musicians dancing on it, a crowd of twelve bouncing in front; a pink light over it at night; notes in a bubble |
| Market | a square, 35% of days | 0.04 to 0.42, the morning | three stalls under striped canopies, a seller behind each, shoppers strolling up and down and stopping at them |
| Street musician | a square, 30% of days | 0.18 to 0.56 | a box and an open case by the fountain, the musician on it, two listeners |
| Open-air cinema | a park, 25% of days | 0.68 to 0.94, only in the dark | a screen on two posts showing a film (a picture changing colour every few seconds, flickering), two rows of deck chairs with people sitting in them |
| March | a street, from one lot in eighteen (a coarse grid) outside the green district, 35% of days | 0.12 to 0.40 | a banner held at its poles and twelve marchers, every other one with a placard, walking four lots down the middle of the street at about 0.7 m/s, chanting ("Più alberi in città!", "Gelato per tutti!") |

The concert and the market share the square's free ground at different
hours (tested). Happenings within 50 m of the character are put up, and
taken down when it walks away or their time is over; the people in them are
figures like the passers-by (`npc::dress`), every one different, from the
seed. Everything put up is in `Movers::crowd`: the character bumps into it
and cars stop for it as for the character, so a march holds up the traffic
behind it. `happywalkHost.map.events` lists those on now within 160 m.

### Sounds

Every sound is synthesised in the page with WebAudio (`web/sound.js`): no
sound files. The game decides what is heard (`game/src/sound.rs`) and the
page asks ten times a second (`hw_sounds`): where the character is and
which way it faces, what goes on sounding (each siren, the character's car
engine), the background (traffic about, how green it is, how dark), and
what has happened since (`Heard` messages and the game's own: a step and
on what, a horn, a bump, a quack, pigeons flying off, a reward). Events
wait for the page in the bridge, at most 48 of them.

- **Steps** sound like what they are on: paving, the road, grass, the
  footbridge's planks, a floor indoors (`sound::ground_at`, tested).
- **Horns** per vehicle: two-tone beeps (lower for vans, the limousine and
  the sports car), the ice-cream van's jingle, the police whoop, a bell for
  bicycles. **Sirens** follow their vehicle: NI-NO in two tones for
  ambulances and fire engines, a rising and falling wail for the police.
- **The park:** quacks from the pond's duck now and then, a flutter when
  the pigeons fly off, birdsong by day where it is green (more often the
  greener), crickets at night.
- **The town's hum,** louder with more traffic about; the character's car
  has an engine note that rises with speed. A reward rings like a till.
- Each sound is placed left or right of the character and quieter with
  distance; beyond 48 m it is not heard. Indoors the town is muffled.

Browsers start sound only after a gesture, so the first key or tap starts
it. The speaker button beside the wardrobe's turns it off and on (kept in
the browser). `happywalkHost.sound` counts what was received and played,
for tests.

### Controls

Every way of moving ends up in one of two things (`game/src/control.rs`):
the **held controls** (`Steer`: how much forward or back, how much turning,
whether to run) or **a point to walk to** (`TapTo`).

| Control | Keys | Touch screen | What the character does |
| --- | --- | --- | --- |
| Walk, back | arrows or W / S, held | the joystick, pushed the way to go | walks while held (3.2 m/s); with the keys, back steps back slowly without turning |
| Turn | arrows or A / D, held | (the joystick turns towards where it points) | turns while held |
| Run | Shift, held | the joystick pushed to the edge | runs (6.2 m/s) |
| Go there | a click on the ground | a tap on the ground | walks there by itself |
| Talk | a click on a person of the case or the officer | a tap on them | walks up to them (stopping 1.3 m short); next to them the chat opens |
| Wave | H | | waves; the nearest passer-by hops |
| Bike | B | the bike icon under the map | gets on its own bike (6 m/s, 9 running) when next to it; again to get off and leave it there |
| Car | M | the car icon under the map | gets in its own sports car (9.5 m/s, 15 running) when next to it; again to get out and leave it there |
| Clip | C | | keeps the last seconds as a video |
| Photo mode | P | | stops the game and circles the character |

Letting go stops the character. Indoors, and in the wardrobe, the
character is always on foot. On a bike or in the car it bumps with a bigger
footprint (the car's is three squares along its length, beside the
driver), pedals or sits at the wheel, and the bike or car turns its wheels
with the ground covered. Keys are read only while the game has them
(click it first), and not while the player types in the chat or the
wardrobe is open.

**The joystick** (`web/controls.js`) is drawn by the page in the bottom left
corner on any touch screen (some app views on a phone report a fine
pointer, so touch points count too), and hidden while the chat is open. It
reports both axes from -1 to 1 (`hw_steer`); below 0.15 it counts as at
rest. It points the way to walk on the screen: pushed right, the character
walks to the right of the screen. The view it is read in is the camera's
when the thumb comes down, and it is kept while the stick is held, so the
camera swinging round behind the character never changes where "right" is
and the character never walks in circles. Pushed to the edge, it runs.

**A tap or a click on the ground** (a short press that hardly moves) sends
the point of the canvas (`hw_tap`); the game finds the ground under it and
the character walks there by itself (`game/src/nav.rs`). In the city a far
point is reached along the streets: down the street it is on to the right
crossing, then along the street the point is on. A point within 12 m, or
anywhere inside a room, is walked to straight. Routes are lists of points
from a plain function. The held controls win over a walk, and walking into
something ends it.

**Bumps.** Everything that can be walked into is a `Solid`: a box aligned to
the ground grid, of a kind (building, lamp post, tree, bench, planter,
fountain, newsstand, and in rooms their walls and furniture). The character
takes a small square on the ground. A step that only grazes a solid slides
along it; a step straight into one is not taken, and the character simply
stops. Only people (a passer-by, a suspect) give a jolt: it is thrown back a
little with its arms up. This is the game's own collision test, a few lines
that are easy to unit test.

### The map

In the top left corner (`web/minimap.js`), a round map of the town around
the character, turned so that ahead is always up, with an N on the rim.
The game publishes it a few times a second (`hw_map`, `game/src/minimap.rs`):
one letter a lot (homes, shops, park, square, villas, each drawn in its
colour, the streets between them), where the character is and which way it
looks, the way a tap set (a dashed line), what is going on in town (a note
for a concert or a musician, a play sign for a film, a dot for a market, a
flag for a march), car parks (a P), home, the office, the character's bike
and car (small pictures, wherever they were left) and **where to go**: the
office while no case is open (and once it is over), otherwise the scene
until all its clues are found, and the doors of the suspects not yet
questioned. A place to go that is off the map is a pointer on its rim. A tap on the map makes it bigger (150 m to the rim instead of
70, with the suspects' names); another makes it small again. Under it,
three icons choose how the character gets about: on foot, by bike, by car
(`hw_ride`); the choice follows the game, which puts the character on foot
indoors. On a phone the map is smaller and sits above the joystick, under
the notebook; it is hidden indoors, in the wardrobe and while chatting.

### Home, and the character's bike and car

The character has a **home** of its own (`rooms::home`): the nearest front
door to the start on another lot than the office's, a short walk away. It
can be gone into like any other door (an ordinary home inside, for now).
Its **bike and car** wait there at the start of the game, the car by the
kerb, the bike on the pavement by the door (`game/src/parking.rs`). The
character gets on only within 3.5 m of one (B, M, or the icons under the
map); further away a bubble says how far it is, and the map shows it.
Getting off leaves the ride where the character is: on a lot it stays
there (the bike beside the character, the car where it was); in the
street the car is pulled to the kerb with two wheels on the pavement, the
character steps out onto the pavement, and a bike is wheeled onto the
pavement; never in a crossing. Going through a door on a ride leaves it by
that door; going to be dressed leaves it where the character was. A parked
ride is a box like any other to walk into, and the traffic swerves round a
car by the kerb as it does round the police. A new town puts both back
home.

### Inside places

Some doors open (`game/src/rooms.rs`): the **detective's office** (the home
nearest the start of the walk), the **shops** where suspects work (the
bakery, the florist, the café, the greengrocer, the newsstand) and the
**homes** where they live. Walking up to an open door (within 0.9 m) goes
in; stepping on the doormat at the room's open front comes back out onto the
pavement, a step from the door. Which doors open is up to the case (the
`Doors` resource): the office, and the places of the people of the case in
play.

**A room is never stored.** It is built the moment the character goes in,
from the kind of place and a number of its own (so two homes are not
furnished alike), and thrown away as soon as it steps back out. Only one
exists at a time, at `ROOMS` (-20000, 0, -20000), far from the city and the
studio. It is two merged meshes: the shell (floor, walls, a pale ground
around it like a table the model stands on), which casts no shadow, and the
furniture, which does. Each kind has its own: the office has a desk, a pin
board with the case, filing cabinets, a bookcase, a coat stand; a shop has a
counter across the back and the wares of its trade; a home has a table and
chairs, a lamp, a bookcase, a plant. While the character is inside, the
room's solids are all there is to walk into, and the city around the door is
left as it was: no chunks stream, no passers-by or vehicles come.

**The camera looks in from the open front**, up high, like looking into a
doll's house, leaning a little towards the character, with the room a
little to the left so the notebook does not cover it.

### Clips, and the camera's moments

**The last seconds are always on tape** (`web/host.js`). Two recorders run
half a turn apart on the game's canvas, each starting over every 30 seconds;
the key `C` stops the one that has run longer and keeps it: a WebM of the last 15 to 30 seconds, handed to
the browser as a download (the shell files it) and listed in
`happywalkHost.clips`. The picture is the canvas, so the bubbles are in it
(the notebook, drawn by the page, is not); the clips have no sound. `?clips=0` in the address turns recording off (encoding
video costs processor time).

**A bump gets a close look** (`game/src/camera.rs`): the camera comes in low
for a second and the first half of it runs at a third of the speed. The
game's name is shown as it starts. **Photo mode** (`P`) stops the game, puts the HUD
away and takes the camera slowly round the character.

### Light and colour

The sun does the lighting: warm and strong, so faces in the sun take their
full colour, while a weaker blue-violet sky light fills the shade, so every
block reads as a volume and the shadows of trees and buildings lie on the
street. The palette is full pastels on a mid-grey asphalt (the palette in
`game/src/models.rs`, and the ground colours in `city.rs`); the fog starts
at 38 m and takes the sky's colour.

**Day and night** (`sky.rs`). A day lasts eight minutes (`Daylight`): one
number, the time of day from 0 to 1, sets everything through six looks
blended in turn (a fresh morning, a pastel noon at 0.3, a pink evening, a
violet dusk, a blue night from 0.72, a peach dawn): the sky and fog colour,
the sun's colour, strength and place (by night it is the moon, low and
blue), and the ambient light. `happywalkHost.daytime(time, cycle)` sets the
time (a cycle of 0 stops the clock: screenshots). As the night comes **the
city lights up**: lit windows, lamp heads, headlights, the bulbs of stalls
and stages and the cinema's screen are coloured with a glow flag in the
palette. They stay in the same meshes as everything else, marked by their
texture coordinates, which point at the white texel of a two-texel emissive
texture (the rest point at the black one): the one shared material
(`NightGlow`) has its warm emission turned up with the dark, and only the
marked faces show it; and the six lamp posts nearest the
character hold real lights (point lights, no shadows) that throw pools of
warm light on the street.

There is only one directional light. In WebGL2 a second one, even dark,
breaks the sun's shadow map: everything then counts as in shade and the sun
lights nothing, which is how the city looked flat and washed out until
2026-11-27 (a fill light for the wardrobe, and a strong ambient light that
made up for the missing sun). In the wardrobe the sun itself turns to shine
the way the camera looks.

### Voxel models

**One size of cube everywhere: 4 cm** (`vox::VOXEL`), the size the
characters are sculpted at, so a house, a car, a bench and a person are
made of the same blocks. A building is a few thousand voxels wide and tall.

The models are **recipes in Rust** (`game/src/models.rs`), all on one
pastel palette in which some colours glow at night. A small builder (`B`,
in MagicaVoxel's axes: `x` right, `y` back with the front at `y = 0`, `z`
up) fills boxes, cylinders, rings, rounded blocks, bars, balls and
"lumps" (superellipsoids, rounder than a box and lighter than a ball: tree
crowns). A building is a function of a `House` (colours, storeys, roof,
balconies, shutters, flower boxes, a climber, a shop's awning and sign);
the villas, the trees, the street furniture, the seven cars, the bike and
the happenings' props (stage, screen, deck chairs, stalls, placards,
banner) each have their recipe. `models::all()` lists them by name.

**Meshed at build time.** `game/build.rs` compiles `models.rs` and the
pure mesher `game/src/voxmesh.rs` into the build script, runs every recipe
and writes each model baked (`HWB2`: the palette, then 13 bytes a face) into
the build's output, at three resolutions: 4 cm, 8 cm and 16 cm cubes
(`vox::Detail`); `vox.rs` includes them in the game. Neighbouring
faces of one colour and one shading become one rectangle (greedy meshing),
and soft ambient occlusion is baked into the vertex colours, except on
models of more than 2,500 faces (`AO_BUDGET`), where it would split the
faces three times over. The build script is compiled optimised (a profile
override in `Cargo.toml`), so baking takes a few seconds. A MagicaVoxel
`.vox` file dropped in `game/assets/vox/` is still baked in by its name.
`VoxLibrary::place(name, at, quarter_turns)` is what a module spawns: one
mesh, its night lights in it. People are sculpted at run
time: see "The character's look".

### The character's look, and the wardrobe

Nobody in the game is drawn by hand. A figure is sculpted from a **look**
(`game/src/figure.rs`): sixteen small numbers saying which skin, which hair
and in what colour, a beard or not, glasses, a hat, what it wears, how tall
it is. Its parts are ellipsoids cut from the voxel grid at about 4 cm a
voxel: a big soft head, a body, short limbs with mitten hands. The face is
on the front of the head: wide-set eyes with a glint, brows, cheeks, a small
mouth.

| Choice | Options |
| --- | --- |
| Skin | 8 tones |
| Height | small, medium, tall |
| Hair | shaved, short, fringe, long, bob, ponytail, bun, curly, spiky; 10 colours |
| Beard | none, stubble, moustache, goatee, full |
| Glasses | none, round, sunglasses |
| Hat | none, beanie, beanie with pompom, cap, sun hat, bow; 12 colours |
| Top | hoodie, T-shirt, jacket, stripes, dress; 12 colours, 12 for the details |
| Scarf | none or 12 colours |
| Bottom | trousers, shorts, skirt; 12 colours |
| Shoes | 12 colours |
| Backpack | none or 12 colours |

**The wardrobe** (`web/wardrobe.js`) is where the player chooses. It opens
the first time the game is played, and from the button in the corner after
that. The character goes to a **studio** far from the city
(`game/src/studio.rs`): it stands on a round podium before a painted
backdrop of a pastel town (`game/assets/backdrop.png`, drawn by
`tools/make_backdrop.py`; a picture, not the game's own city). The backdrop
hangs from the camera and is sized to cover any window without being
stretched; the camera goes round to the front, the sun turns to light the
character, which does not move, and every choice rebuilds it on the spot. (The
browser cannot draw the game's canvas see-through, so the picture is in the
game, not behind it.)

**The town's name comes first**, at the top of the wardrobe, with a button
that suggests one (Borgo Pastello, Villa Confetto, Pandolce...). **The name
is the city:** it is hashed into the seed (`city::seed_for`), so the same
name always gives the same town, and naming it anew moves the game to that
town at once (the old one is dropped and the new one grows around the
character). The name is kept per profile, and the people of the case are
told it. One button rolls a look at random, the other keeps
the look (per profile, in the browser's storage) and closes. The panel is
built from the game's own list (`hw_look_options`) with LiteAura's shared
controls (colours as `swatches`, styles as chips), so a choice added in
`figure.rs` shows up without the page being touched; its words, in Italian
and English, are in `wardrobe.js`.

**Passers-by are made the same way**, each from a number out of the city's
seed (`Look::random`). **Nobody looks like anybody else**: a test builds
everyone in a stretch of 60 by 60 lots, for two seeds (over 3000 people),
and finds no two drawn alike. The seed also means a street keeps its
people: walking away and coming back, you meet the same ones again, as in a
real neighbourhood. The unusual is kept unusual (most have no beard,
no glasses, natural hair). A passer-by is drawn in two meshes, everything
above the hips and a leg used twice.

To add an option: add its name to the list in `figure.rs` and handle its
number where the part is sculpted. A look from outside the game (the page,
an older save) is never trusted: missing fields take their default, values
out of range are brought in.

### Known limits

- The notebook's words are in Italian and English only; the people of the
  case answer in the player's language anyway.
- The camera keeps out of buildings, not out of tree crowns.
- Everything the case says comes from the language model: with AI off or
  unreachable, a case opens but nobody answers, and the chat says so.
- The game is slower than real time below 20 frames a second (a long frame
  never carries the character through a wall).

## Desktop widget

`web/widgets.json` offers one desktop widget, `play` ("Play"), drawn by
`web/widget.js` with `web/widget.css` (prefix `happywalk-w-`). The key art
is `web/widget-art.webp`, the market square from `docs/screenshots/market.webp`
cropped below the game's overlays.

| Size | Shows |
|---|---|
| 2x2 | The city full bleed; over it "Happy Walk", the next case's number (or "A client is waiting at the office" before the first) and the play button. |
| 4x2 (default) | The same, wider: the city's name and three numbers, cases solved, level (one up every two solved, as in `mystery.rs`) and money earned. |

Data: nothing from the server. The game's page keeps how far the player
has come in localStorage per profile (`happywalk.progress.<profile id>`,
`{ case, solved, failed, money }`, written by `host.js` from the notebook)
and the city's name (`happywalk.city.<profile id>`); the widget reads
them on mount, on `storage` (the game's frame writes them while it runs)
and every 30 s while the desktop is visible. The play button, or a tap
anywhere on the card, opens the game's window. No settings, no GPU work.

## Mysteries

Happy Walk is a detective story: the character is the assistant of a
detective who is never seen (the player), and the player's town has small
absurd crimes to solve, one case after another, longer and more tangled as
the levels go up. Nobody in it has fixed lines: the client and the suspects
are played by the language model, and the character itself says nothing.

### Playing a case

`game/src/mystery.rs` puts a generated case in the town and runs it:

1. **The office.** The game starts in the detective's office. With no case
   open, a client comes in after about 2.5 seconds, stands before the desk
   and tells what happened (the model plays them, from the case's facts and
   anything they glimpsed). The notebook gets the crime, the scene, the
   client's name and what they saw. The client stays in the office until the
   case is over and can be questioned like anyone else.
2. **The people.** Every suspect has a space of their own (`spaces_of`): the
   shop they work in, if they work in one and nobody else of the case is
   there already, otherwise a home near their usual place, never a door
   shared with another. The notebook lists each suspect with where they are
   ("il forno", "a casa"), how far the door is, and a button that walks the
   character there (`hw_go`); outside, it also tells how far the office is.
   Inside, the suspect stands beside the counter or in the room, a name over
   their head.
3. **The chat.** A click or tap on someone of the case (or the officer at
   the scene) walks the character up to them (`control.rs`: the figure is
   picked on the screen from its feet to its head, the nearest to the
   camera wins, and the walk stops 1.3 m short). Next to someone (within
   2.6 m) a chat sheet rises along
   the bottom of the screen, like a messaging app: their name and role, the
   conversation, the input with a microphone button and a send button. It
   can be put away and opened again, and goes when the character walks off. The player writes a question, picks one of three
   suggested ones (where were you, did you see anything strange, what is
   that on you), or dictates with the microphone button. The message goes to
   the game (`hw_chat`), which asks the model to answer as that person, from
   a persona the case writes for them (`client_persona`, `suspect_persona`)
   and the whole conversation so far as history: an innocent tells the truth
   about where they were and with whom and may let a harmless secret slip;
   the culprit lies about where they were and never admits it. Nobody invents
   clues: the personas forbid it. The answer shows in the chat. A late or failed
   answer shows a note in the chat instead. Each person has a conversation of
   their own, kept for the whole case.
4. **The notes.** After a suspect's first answer the notebook notes what
   shows (the traces they carry), where they say they were, and what they
   saw (`suspect_notes`).
5. **The scene**, outside, is marked by a floating question mark by its
   place; walking up to it (within 3 m) notes the trace found there.
   **The police** are there too while the character is within 80 m
   (`game/src/police.rs`): a police car parked along the kerb with two
   wheels on the pavement, beacons flashing, clear of lamps, trees, wares
   and the marker (`patrol_spot`), and an officer in a blue cap and jacket
   beside it. The traffic swerves round the car towards the middle of the
   street and slows down. The officer can be questioned like anyone else
   (their own suggested questions): they tell what was found at the scene
   and give a lead, never the answer: a suspect who was about and may have
   seen the culprit, else an alibi worth checking, else to look at what the
   suspects carry (`lead`). After their first answer the notebook notes the
   trace and the lead.
6. **The accusation**, with the notebook's Accuse button by each suspect.
   Right: the culprit confesses with their absurd motive, in their own chat,
   and the case pays a reward (40 € plus 20 € a level), noted in the
   notebook and added to the money earned.
   Wrong: the notebook says who it really was, who got away. Either way the
   notebook offers "Prossimo caso" ("Next case"); back at the office the
   next client comes in.

**The notebook** (`web/notebook.js`) is drawn by the page from what the
game publishes (`hw_case`) a few times a second, with LiteAura's controls,
and folds away. The chat box is built once and kept, so what the player is
typing is never lost when the rest is redrawn. **Progress** (the next case's
number, cases solved and failed, money earned) is kept per profile and shown
at the foot of the notebook; the level goes up one every two cases solved.

Tried on 2026-11-27 in a headless browser against a stand-in model: the
office, the client's opening and a question, out of the door, the walk to a
suspect's shop with the notebook's button, the chat, the notes and an
accusation. Not yet tried with the real configured model or a real
microphone.

### The case generator

`game/src/case.rs` writes a whole case from the town's seed, a case number
and a level, before anyone plays it: the crime, the motive, who reports it,
the suspects (name, job, manner, a little innocent secret, a look from the
figure generator, where they hang out, the traces they carry, an alibi) and
the clues. The language model will only act it out: it cannot change the
culprit or invent a clue that matters.

Crimes are rows in a table, all absurd: all the bread gone overnight, the
fountain painted blue, forty ducks in the café, the florist's flowers
swapped for broccoli, a scarf knitted for every tree in the park, chairs
glued to the café's ceiling...

Three kinds of clue:

- **a trace** at the scene (floury footprints, drops of blue paint, a trail
  of feathers...); whoever did it carries it, and some jobs carry it too (a
  baker is always floury), learned by talking to them;
- **a sighting**: something a witness saw of the culprit (glasses, a beard,
  a hat, tall, short, the colour of their hair or clothes), which the player
  can check by looking at the suspects, since every one is drawn
  differently;
- **an alibi**: innocents were somewhere in twos or threes and each names
  the other, so asking either confirms it; the culprit claims to have been
  with someone who was in fact elsewhere.

**Every case is fair**: the generator only keeps a case where the culprit
fits every clue and each innocent is ruled out by at least one
(`Case::is_fair`). Tests check it on four towns, eight levels, sixty cases
each.

**Levels** make cases longer:

| Level | Suspects | What changes |
| --- | --- | --- |
| 1 | 3 | only the culprit carries the trace: the trace settles it |
| 2 | 4 | an innocent carries the same trace; witnesses to find |
| 3 | 5 | alibis; sightings rule out fewer at a time |
| 4+ | 6 | more innocents with the trace, more clues needed |

To read a case without playing it:

```sh
cd plugins/happywalk/game && cargo run --example case -- "Borgo Pastello" 4 4
```

## Latency

The chain is short now: what takes time is the model's answer. The page logs
how long each request took, with the model's name and the route's own time
(`brain #<id> <ms> ms (<model>, server <ms> ms)`), and the game reports it as
a `brain` lap (`game/src/telemetry.rs`), kept in the `Latency` resource
(last, mean, worst, count). The page also logs `game-load`, from start to the
game module running. Both logs go to the browser console with the prefix
`[happywalk]` and to the log panel in the window (**F2**). **F3** shows the
timings in the game's corner, with how many meshes exist, how many are drawn
and their triangles. `happywalkHost.state` gives the character's place,
facing, pace and whether it walks (tests use it).

## Build and run

The core caches a web app's files for good and asks again only for
`index.html`, so the page loads `host.js` and its modules with the build's
number (`?v=<build>`), and the number counts the page's scripts as well as
the game: after changing anything in `web/`, run `build-web.sh` again.

```sh
plugins/happywalk/scripts/build-web.sh          # the game → web/game/<build>/
cargo build --release -p shiny-happywalk-plugin # the plugin process
```

`web/game/` is build output and is not committed. The script needs the
`wasm32-unknown-unknown` target and a `wasm-bindgen` CLI of the version pinned
in `game/Cargo.toml`.

Unit tests: `cargo test -p shiny-happywalk-plugin` (the brain route's
checks: the conversation in order, the answer's shape, a long reply cut) and
`cargo test` in `game/` (the city and its solids, routes along the streets,
walking, turning, sliding and bumping, the joystick, rooms that leave a way
from the door to whoever is there, every suspect with a door of their own,
the personas and the notes, fair cases, the bridge's parsing, the latency
figures).

The game's typeface is DejaVu Sans Bold (`game/assets/`, with its licence):
the engine's built-in font has no accented letters.

## How the game is kept easy to grow

These are rules, not hopes: new work follows them.

- **One Bevy plugin per module, talking through messages.** A module owns
  its state and announces what happened (`Order`, `TapTo`, `Bumped`,
  `Passage`, `BrainAnswered`, `Detective`); nobody reaches into another module's components. A new feature
  is a new plugin added to the list in `game/src/lib.rs`, reading the
  messages it cares about.
- **Content is data, found by name.** A voxel model is a recipe in
  `game/src/models.rs` listed in `models::all()` (or a `.vox` file dropped in
  `game/assets/vox/`). The city is a list of `Prop`s (model, place, turn,
  solid or not): whatever writes
  the list, a fixed layout or a generator, changes nothing else. Crimes,
  traces and jobs are rows in the case generator's tables, and a room's
  furniture is a list of boxes per kind of place. Adding a thing to the
  street, a crime or a kind of room does not touch the engine code.
- **The rules are plain functions with unit tests.** Walking and bumping,
  routes, laying out the city and its rooms, meshing a model, writing a case
  and the personas the model is given: each works without a window or a
  browser and is tested that way (`cargo test` in `game/`).
- **The host stays behind the bridge.** Only `bridge.rs` and `web/host.js`
  know about LiteAura. The game sees calls in and answers in, and asks the
  model out.
- **Nothing waits.** Every call out of the frame is asynchronous, and a
  late answer is a note in the chat, not a stuck game.

### Performance budget

- **Two draws a chunk.** Everything of a chunk that stands still is merged
  when the chunk is built (`city::chunk_geometry`) into two meshes: the
  ground (street, pavement, dashes), which casts no shadow, and what stands
  on it (buildings, trees, benches...), which does. The models share one
  material with the colour in the vertices, so nothing is lost. A chunk is
  two draws instead of twenty. People and vehicles stay separate, since they
  move.
- **Coarser farther away.** Each model is baked at three resolutions
  (2×2×2 voxels become one, of the colour most of them have:
  `Grid::halved`). A chunk takes the finest (4 cm) when its lot's nearest
  edge is within 7 m of the character, half (8 cm) within 26 m, and a
  quarter (16 cm, without the small things) beyond (`city::detail_for`, with
  2 m of margin so walking along the line does not rebuild it back and
  forth). The details are looked at again every 1.5 m walked; a chunk at
  the wrong one is built again, nearest first, and the new meshes replace
  the old in the same frame.
- **Night lights cost no mesh.** What glows is in the same mesh as the rest,
  marked by its texture coordinates (see "Light and colour"). On WebGL2
  Bevy's cost per mesh (`prepare_mesh_bind_groups`) is the dearest part of
  a frame, far more than the triangles: a separate glowing mesh for every
  chunk and every car cost 2.7 ms a frame.
- **Nothing past the fog.** Chunks farther than 72 m from the camera, and
  people, cars and bikes farther than 56 m, are not drawn
  (`VisibilityRange`); frustum culling skips what is behind. The fog is
  whole at 56 m, so nothing visibly pops.
- **Few triangles.** Greedy meshing, solid models (a hollow one would be
  drawn inside too), no undersides, ambient occlusion only on small models
  and lumps instead of balls keep a building under about 3,000 quads at 4
  cm, and under 1,000 far away.
  `cargo run --example stats` in `game/` lists every model's cost; one that
  is placed many times is worth keeping light.
- **Shadows only nearby.** Shadows draw the city a second time: one
  cascade, 38 m, on a 1024-pixel map (a quarter of the default's work,
  sharp enough for blocky shapes).
- **Few lights.** The sun (or moon) is the only light that casts shadows;
  at night six street lamps, a stage's and a screen's lights are point
  lights without shadows. The camera keeps a single light cluster, so every
  light it sees counts on every pixel: a light that is off is hidden, not
  only dark. The glow material is written only when its emission changes
  (a material written to is prepared again for the GPU).
- **Not more pixels than the look needs.** At most 1.5 device pixels per CSS
  pixel are drawn, whatever the screen's density.
- **Only the city nearby exists.** 25 chunks are on screen at most, built
  one a frame so walking never stutters; passers-by live in the nearest
  nine.
- **Measured, not guessed.** F3 shows, under the latencies, how many meshes
  exist, how many are drawn and their triangles; the page reads the same as
  `happywalkHost.render`. On 2026-11-26 (seed 2026, 1280×720, the same four
  views) the meshes in the world went from about 490-570 to 90-120 and the
  meshes drawn from 220-270 to 40-90, at the same triangles; frame time on
  the CPU went from 14.4 to 13.4 ms. What is left is mostly the engine's own
  fixed cost per frame (allocations, bind groups), not what is drawn.
  On 2026-12-04 (release builds, headless Chromium on the GPU under Xvfb,
  1280×720, the same views) the move to 4 cm cubes first took the CPU's
  frame from 12.8 to 17-18 ms (50-55 frames a second instead of 60) with
  three times the triangles; the three details, one mesh a chunk fewer and
  hidden lights brought it back to 14.5-15.5 ms by day (60 frames a second)
  and 15.5-16.5 ms at a concert or a film at night (55-57). The same
  page's `requestAnimationFrame` callbacks, timed, give the CPU's share;
  Chrome's profiler on a build with `CARGO_PROFILE_RELEASE_STRIP=false`
  names the functions.
- **Collision looks only nearby.** Solids are kept per chunk; a step tests
  the one or two chunks it touches, however big the city is.
- **A small engine.** Bevy is built with only the features the game uses
  (`game/Cargo.toml`); the release build is optimised for size.
- **Rooms cost nothing until entered.** A room is two meshes, built when
  the character goes in and dropped when it comes out; meanwhile the city
  does not stream, and passers-by and traffic wait.
- **Frames first.** The model is a request and dictation runs in a worker;
  systems that have nothing new do nothing (texts are
  rewritten only when their source changes, chunks are looked at only when
  the player enters a new one).
- Targets to hold as the game grows: 60 frames a second on the kiosk's
  GPU, under 150 draw calls in view, under 10 MB to download.

## Plan

The game began as a walk steered only by voice, with a character that
answered back with ironic lines. On 2026-11-27 it became a detective story
with ordinary controls: the voice commands, the character's lines and its
spoken voice, the errands, the stand-in lines and the passers-by's lines were
taken out. The phases below are kept as history, with what is left of each.

- **Phase 0, foundations (done):** the workspace, one Bevy plugin per
  module, the bridge, and the latency log.
- **Phase 1, basic voice control (removed):** commands on a restricted
  grammar, acted on from partial results. Replaced by the keys, the touch
  joystick and a tap on the ground; bumps stay.
- **Phase 2, the character's brain (removed):** lines and actions from the
  user's model. The brain route now plays the people of a case instead.
- **Phase 3, the voxel look (done):** one shared pastel palette; a kit of
  voxel models (buildings, villas, trees, street furniture, cars, the bike,
  the happenings' props) written as recipes in Rust and meshed at build
  time, all of 4 cm cubes like the characters (since 2026-12-04; before,
  each kind of model had its own size and the models were `.vox` files
  written by a Python script); a day of eight minutes with a night lit by
  windows and street lamps.
- **Phase 4, a city from a seed (done):** a generator that writes each
  chunk's props from the seed (districts, four kinds of lot, shops that are
  named places), chunks spawned and dropped around the player, no edge.
  Still to do in later phases: lots of other sizes and streets that are not
  a plain grid, building fronts assembled from kit pieces.
- **Phase 5, people and traffic (done):** passers-by (now silent, they
  hop), cars and bikes that always stop for the character, waving. Not
  done: things that tumble when kicked (and so no avian3d yet).
- **Phase 6, errands (removed):** the routes along the streets stay, for a
  tap on the ground and the notebook's buttons.
- **Phase 7, made to be shared (done):** clips of the last seconds (now
  without sound), a close slowed look at bumps, a title, photo mode.
- **Phase 8, refinement of the look (done; asked for by the author on
  2026-11-25):** a building is a function with options (balconies with pots,
  shutters, flower boxes, a climber up a corner, a chimney, a roof garden),
  each district has its own manner of house (old centre: warm walls, red
  roofs, balconies and shutters; town: cool colours, taller, flower boxes
  and climbers; green side: low houses with plants on walls and roofs), and
  shops have their wares outside (a board, buckets of flowers, a table with
  chairs, crates of fruit). All of it is content in
  `game/src/models.rs` and the generator's tables. More of the same is
  welcome any time: laundry lines, signs with letters, a seaside.
- **Phase 11, a livelier town (done, asked for by the author on
  2026-12-04):** one size of cube for everything, villas, day and night with
  the city's lights, the character's own bike and car, police cars, a
  limousine and a sports car in the traffic, the map with where to go, and
  happenings: concerts, markets, street musicians, open-air cinema, marches.
- **Phase 12, the town's services (in progress, asked for by the author
  on 2026-12-04):** done: ambulances and fire engines in the traffic, sirens
  that the traffic pulls over for, the police and an officer to question at
  the scene, a reward for each case solved; the character's home and office
  on the map, the bike and the car parked at home and left wherever the
  character gets off, car parks; a tap on a person walks up to talk;
  traffic lights, zebra crossings and bike lanes, passers-by who make room
  for each other, look in shop windows and cross the street; parks with a
  pond, a footbridge, fish, ducks, pigeons, a squirrel and gulls; sounds
  made with WebAudio. Phase 12 is done.
- **Phase 9, ready to publish (prepared, not published):** the publish
  workflow builds the game for the web (`build-web.sh`) before packing the
  plugin; CI tests the game and checks that it compiles for the web. `publish = false` stays
  until the author has played it on the kiosk; see "Before it is
  published".
- **Phase 10, the detective story (built; tried against a stand-in model):**
  the office and a client per case, rooms built on the spot for the office,
  shops and homes, suspects in spaces of their own, the notebook's chat with
  dictation on demand, the controls.

## Before it is published

What nobody has checked yet, because it needs the real machine and a
person:

1. **A case with the real model.** The whole flow was tried only against a
   stand-in model. How the configured model plays a client and the suspects
   over a long conversation, and how long it takes, is untried.
2. **Dictation.** The microphone button was never used with a real
   microphone.
3. **Frame rate on the kiosk's GPU.** Every run here was on a software
   renderer (2 to 8 frames a second). The budget above is 60.
4. **The touch joystick** on a real touch screen.
5. **Ollama.** The constrained-output path was never run against a model
   (the server's default is a cloud model with no credit left); the
   OpenAI-compatible path was.
6. **Clips in the shell.** The download works in a browser; whether the
   kiosk's shell files it where the player expects is untried.

To try it on the kiosk:

```sh
plugins/happywalk/scripts/build-web.sh
cargo build --release -p shiny-happywalk-plugin
scripts/stage-plugin.sh happywalk ~/.local/share/shiny/plugins/happywalk
```

then restart the server (or let its plugin watcher pick the new files up)
and open Happy Walk from the tray.

## Licences

| What | Licence | Note |
| --- | --- | --- |
| Bevy and its crates | MIT or Apache-2.0 | see `game/Cargo.lock` for the full tree |
| DejaVu Sans Bold (`game/assets/`) | Bitstream Vera / DejaVu licence | free to redistribute; the licence file is beside it |
| The voxel models | this repository's | recipes in `game/src/models.rs` |
| Vosk and its models (dictation) | Apache-2.0 for the library; **each language's model has its own licence** | the models are LiteAura's (`voice/download_vosk.py`): check the ones shipped |
| The language model | the user's own choice in Settings | nothing is shipped with the game |

The line in bold is the "licence of the model weights" the plan asks to
verify before a release: it is LiteAura's engine, not the game's, but the
game is one more use of it. The game no longer uses LiteAura's voice
(text to speech).
