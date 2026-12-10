//! Reading the local account database (`/etc/passwd`, `/etc/group`).
//!
//! Files, not NSS: the helper manages local accounts only, and reading the
//! files under a configurable root lets the tests use a fake system.

use std::path::Path;

use serde::Serialize;

/// The uids `adduser` gives people (Debian's `FIRST_UID`..`LAST_UID`).
pub const FIRST_UID: u32 = 1000;
pub const LAST_UID: u32 = 59999;

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    /// The first GECOS field.
    pub full_name: String,
    pub home: String,
    pub shell: String,
}

impl Account {
    /// A person's login account: a people uid and a shell that logs in.
    pub fn is_human(&self) -> bool {
        (FIRST_UID..=LAST_UID).contains(&self.uid)
            && !self.shell.is_empty()
            && !self.shell.ends_with("nologin")
            && !self.shell.ends_with("/false")
            && !self.shell.ends_with("/sync")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub name: String,
    pub gid: u32,
    pub members: Vec<String>,
}

/// What the helper knows about the system at one moment.
#[derive(Debug, Clone, Default)]
pub struct Db {
    pub accounts: Vec<Account>,
    pub groups: Vec<Group>,
}

/// An account as the server sees it.
#[derive(Debug, Serialize, PartialEq)]
pub struct Listed {
    pub name: String,
    pub uid: u32,
    pub full_name: String,
    pub admin: bool,
}

impl Db {
    pub fn read(root: &Path) -> std::io::Result<Self> {
        let passwd = std::fs::read_to_string(root.join("etc/passwd"))?;
        let group = std::fs::read_to_string(root.join("etc/group"))?;
        Ok(Self { accounts: parse_passwd(&passwd), groups: parse_group(&group) })
    }

    pub fn account(&self, name: &str) -> Option<&Account> {
        self.accounts.iter().find(|a| a.name == name)
    }

    pub fn account_by_uid(&self, uid: u32) -> Option<&Account> {
        self.accounts.iter().find(|a| a.uid == uid)
    }

    pub fn group(&self, name: &str) -> Option<&Group> {
        self.groups.iter().find(|g| g.name == name)
    }

    /// Is `account` in `group`, as a listed member or by its primary group?
    pub fn in_group(&self, account: &Account, group: &str) -> bool {
        self.group(group).is_some_and(|g| {
            g.gid == account.gid || g.members.iter().any(|m| m == &account.name)
        })
    }

    /// The people who can administer the computer.
    pub fn admins(&self, admin_group: &str) -> Vec<&Account> {
        self.accounts
            .iter()
            .filter(|a| a.is_human() && self.in_group(a, admin_group))
            .collect()
    }

    /// Every person's account, sorted by name.
    pub fn list(&self, admin_group: &str) -> Vec<Listed> {
        let mut out: Vec<Listed> = self
            .accounts
            .iter()
            .filter(|a| a.is_human())
            .map(|a| Listed {
                name: a.name.clone(),
                uid: a.uid,
                full_name: a.full_name.clone(),
                admin: self.in_group(a, admin_group),
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }
}

pub fn parse_passwd(text: &str) -> Vec<Account> {
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .filter_map(|line| {
            let f: Vec<&str> = line.split(':').collect();
            if f.len() < 7 {
                return None;
            }
            Some(Account {
                name: f[0].to_string(),
                uid: f[2].parse().ok()?,
                gid: f[3].parse().ok()?,
                full_name: f[4].split(',').next().unwrap_or("").to_string(),
                home: f[5].to_string(),
                shell: f[6].to_string(),
            })
        })
        .collect()
}

pub fn parse_group(text: &str) -> Vec<Group> {
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .filter_map(|line| {
            let f: Vec<&str> = line.split(':').collect();
            if f.len() < 4 {
                return None;
            }
            Some(Group {
                name: f[0].to_string(),
                gid: f[2].parse().ok()?,
                members: f[3].split(',').filter(|m| !m.is_empty()).map(str::to_string).collect(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
shiny-greeter:x:990:990::/var/lib/shiny-greeter:/usr/sbin/nologin
anna:x:1000:1000:Anna Rossi,,,:/home/anna:/bin/bash
luca:x:1001:1001:Luca:/home/luca:/bin/bash
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
broken line
";
    const GROUP: &str = "root:x:0:
sudo:x:27:anna
anna:x:1000:
luca:x:1001:
";

    #[test]
    fn reads_people_and_admins() {
        let db = Db { accounts: parse_passwd(PASSWD), groups: parse_group(GROUP) };
        assert_eq!(db.accounts.len(), 6, "the broken line is skipped");
        let list = db.list("sudo");
        assert_eq!(list.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["anna", "luca"]);
        assert_eq!(list[0].full_name, "Anna Rossi");
        assert!(list[0].admin && !list[1].admin);
        assert_eq!(db.admins("sudo").len(), 1);
    }

    #[test]
    fn a_primary_group_counts_as_membership() {
        let db = Db {
            accounts: parse_passwd("ops:x:1005:27:Ops:/home/ops:/bin/bash\n"),
            groups: parse_group("sudo:x:27:\n"),
        };
        assert!(db.in_group(&db.accounts[0], "sudo"));
    }
}
