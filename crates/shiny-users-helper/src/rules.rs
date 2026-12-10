//! What a name, a full name and a password may look like.

/// Names that would be confusing or dangerous for a person's account, even
/// when no such account exists yet on this system.
const RESERVED: &[&str] = &[
    "root", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp",
    "proxy", "www-data", "backup", "list", "irc", "gnats", "nobody", "systemd-network",
    "systemd-resolve", "systemd-timesync", "messagebus", "avahi", "colord", "cups",
    "saned", "polkitd", "sshd", "admin", "administrator", "sudo", "wheel", "staff",
    "users", "shiny", "shiny-greeter", "liteaura", "guest", "lpadmin", "scanner",
    "video", "audio", "bluetooth", "plugdev", "netdev", "input", "render",
];

pub const MIN_PASSWORD: usize = 8;
const MAX_PASSWORD: usize = 256;
const MAX_FULL_NAME: usize = 64;

/// A new account name: `^[a-z][a-z0-9_-]{0,31}$`, not reserved. Stricter than
/// Debian's `NAME_REGEX`, so it is always accepted by `adduser` and safe as a
/// systemd instance name and on a command line.
pub fn username(name: &str) -> Result<(), &'static str> {
    let bytes = name.as_bytes();
    let well_formed = !bytes.is_empty()
        && bytes.len() <= 32
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'));
    if !well_formed {
        return Err("use 1 to 32 lowercase letters, digits, - or _, starting with a letter");
    }
    if RESERVED.contains(&name) {
        return Err("this name is reserved for the system");
    }
    Ok(())
}

/// A name that already passed [`username`] or exists: safe to pass on.
pub fn plausible_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && !name.starts_with('-')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

/// The full name shown on the login screen (the first GECOS field).
pub fn full_name(name: &str) -> Result<(), &'static str> {
    if name.chars().count() > MAX_FULL_NAME {
        return Err("the name is too long");
    }
    if name.chars().any(|c| c.is_control() || matches!(c, ':' | ',' | '=' | '\\')) {
        return Err("the name cannot contain : , = or \\");
    }
    Ok(())
}

pub fn password(password: &str) -> Result<(), &'static str> {
    if password.chars().count() < MIN_PASSWORD {
        return Err("the password needs at least 8 characters");
    }
    if password.len() > MAX_PASSWORD {
        return Err("the password is too long");
    }
    if password.chars().any(|c| matches!(c, '\n' | '\r' | '\0')) {
        return Err("the password cannot contain line breaks");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames() {
        for good in ["anna", "luca-rossi", "m_1", "a"] {
            assert!(username(good).is_ok(), "{good}");
        }
        for bad in [
            "", "Anna", "1anna", "-anna", "anna rossi", "anna;rm", "anna/..", "ànna",
            "anna.rossi", "root", "shiny-greeter", "sudo", &"a".repeat(33),
        ] {
            assert!(username(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn full_names() {
        assert!(full_name("Anna Rossi").is_ok());
        assert!(full_name("").is_ok());
        assert!(full_name("Zoë O'Brien").is_ok());
        for bad in ["a:b", "a,b", "a\nb", "a=b", &"x".repeat(65)] {
            assert!(full_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn passwords() {
        assert!(password("correct horse").is_ok());
        assert!(password("with:colon").is_ok(), "chpasswd splits at the first colon only");
        assert!(password("short").is_err());
        assert!(password("line\nbreak!").is_err());
        assert!(password(&"x".repeat(300)).is_err());
    }
}
