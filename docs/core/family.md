# Family

Family turns an account into a child's account: the parent decides what the
child can use, for how long and until when, and LiteAura applies it in every
part of the system. It is a help for parents, not a foolproof control: the
interface says so, and so does this page.

The rules are enforced in four places, all reading the same file
(`/etc/liteaura/family/<user>.json`, which the child cannot change):

| Where | What it does |
|---|---|
| [`shiny-users-helper`](../../crates/shiny-users-helper) (root) | Creates the account, keeps rules and minutes, ends the session if the screen lock is bypassed, refreshes the website lists and the law table weekly. |
| [`shiny-auth`](../../crates/shiny-auth) (login screen) | Refuses to sign the child in at bedtime or with no time left, and says why. |
| The server ([`src/services/family.rs`](../../src/services/family.rs)) | Hides apps, blocks system changes, gives the assistant fixed instructions, counts active minutes. |
| The LiteAura shell ([`crates/liteaura/src/family.rs`](../../crates/liteaura/src/family.rs)) | Filters websites, forces safe search, family DNS. |

Technical details (files, helper operations, filter order, lists, laws):
[data-and-auth.md › Family](data-and-auth.md#family-child-accounts). Routes:
[api/users.md](../api/users.md).

## For the parent

An administrator creates the account in **Settings › Users › Add** with the
type **Child**, the month and year of birth and the country. Every change
afterwards is made from the child's **Family** pane (the people icon on the
child's row), behind the same padlock as the rest of the page.

The age band follows the birth date and changes by itself at a birthday;
only values still at the old band's starting value move, the parent's own
choices stay.

| | Under 9 | 9 to 12 | 13 to 17 |
|---|---|---|---|
| Websites | only the sites the parent adds | filtered | filtered |
| Blocked kinds of sites | adult, gambling, dating, violence, drugs, weapons, social networks, chat, online games, scams | the same without social networks and online games | adult, gambling, drugs, scams |
| Daily time | 1 hour | 2 hours | no limit |
| Bedtime | 20:00 to 07:00 | 21:00 to 07:00 | 23:00 to 06:30 |
| Mail | hidden | hidden | allowed |

Proxies and VPNs are always blocked. Apps are shown or hidden by their age
rating (below); an app without a rating is hidden until the parent allows it.

The pane also offers:

- **Exceptions**: more time, a site, an app, social media or no bedtime, for
  1 hour, for today or always. They are given only here: the child's screen
  has no button to ask.
- **Country**: the social media law of the child's country, with its source.
  Where the law lets a parent agree, a **consent** switch records it with the
  date; where it does not, the pane says so, and an exception remains the
  family's choice.
- **Assistant**: on or off. When on it always follows instructions written
  for a child of that age, which the child cannot remove, and it has no
  terminal, no file deletion and no unfiltered web search.
- **Last 7 days**: minutes per day and the apps used most. The parent does
  not see chats or browsing history.

## For the child

- Settings shows only personal sections (account, appearance, desktop,
  keyboard and similar), with the note "Some settings are managed by a
  parent".
- Five minutes before the end of the day's time a toast says so.
- When the time is up, or at bedtime, a full screen without buttons covers
  the desktop; the session is not closed, so nothing is lost. If the screen
  is bypassed and the computer is still used five minutes later, the
  session ends.
- A blocked site opens "Blocked by the family settings", without buttons.

## For plugin authors

- Declare an OARS 1.1 age rating in `plugin.toml` (`[content_rating]`, see
  the [manifest reference](../plugins/reference.md)). Without it the plugin
  is hidden from children.
- A process plugin can ask `services::is_family_child()` (SDK) and hide
  content marked explicit, as Videos, Feeds and Music do.
- Never offer a child a way to ask for an exception or to change the rules.

## Testing

Never on this computer's accounts. Run the helper in dry run on a fake
system with a demo password and point demo servers at it, one as the
administrator and one as the child (`SHINY_FAMILY_USER`), as described in
[api/users.md › Testing](../api/users.md#testing). The real commands run in a
throwaway Debian (`scripts/test-users-helper.sh`); the shell filter is tried
in Xvfb with a fake child's rules.
