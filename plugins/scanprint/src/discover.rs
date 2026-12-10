//! Printers on the network (or on USB through `ipp-usb`) that are not
//! added yet.
//!
//! `ippfind` (CUPS' DNS-SD browser, over avahi) lists the IPP printers that
//! announce themselves; the ones already behind a CUPS queue are left out,
//! matched by host, port and resource, or by service name for `dnssd://`
//! queues. Nothing is added here: the user taps Add.

use std::collections::HashSet;
use std::process::Command;
use std::time::Duration;

use serde::Serialize;

/// How long `ippfind` listens for announcements.
pub const LISTEN: Duration = Duration::from_secs(3);

/// A printer found on the network.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    /// What to give `lpadmin -v`.
    pub uri: String,
    /// Its DNS-SD service name ("HP OfficeJet 8010 [A1B2C3]").
    pub name: String,
    /// Make and model when it says (`ty`).
    pub make_model: String,
    /// Where it says it is (`note`).
    pub location: String,
    pub host: String,
    /// Reached through `ipp-usb` (a USB printer on this computer).
    pub usb: bool,
}

/// Parse `ippfind --exec printf` output: one `uri \t name \t ty \t note \t
/// uuid` line per service. The same printer announced over `ipp` and `ipps`
/// (same UUID, or same name and host) appears once, `ipps` preferred.
pub fn parse(output: &str) -> Vec<Found> {
    let mut out: Vec<(Found, String)> = Vec::new();
    for line in output.lines() {
        let mut cols = line.split('\t');
        let uri = cols.next().unwrap_or("").trim();
        if !(uri.starts_with("ipp://") || uri.starts_with("ipps://")) {
            continue;
        }
        let name = clean(cols.next().unwrap_or(""));
        let make_model = clean(cols.next().unwrap_or(""));
        let location = clean(cols.next().unwrap_or(""));
        let uuid = clean(cols.next().unwrap_or("")).to_ascii_lowercase();
        if UriParts::parse(uri).is_none() {
            continue;
        }
        let host = raw_host(uri);
        let found = Found {
            uri: uri.to_string(),
            name: if name.is_empty() { host.clone() } else { name },
            make_model,
            location,
            usb: is_local_host(&host),
            host,
        };
        let same = |(f, u): &(Found, String)| {
            (!uuid.is_empty() && *u == uuid) || (f.name == found.name && f.host == found.host)
        };
        match out.iter().position(same) {
            Some(i) => {
                if found.uri.starts_with("ipps://") && !out[i].0.uri.starts_with("ipps://") {
                    out[i].0 = found;
                }
            }
            None => out.push((found, uuid)),
        }
    }
    out.into_iter().map(|(f, _)| f).collect()
}

/// The host as the printer announces it (`office.local`), for display.
fn raw_host(uri: &str) -> String {
    let rest = uri.split_once("://").map(|(_, r)| r).unwrap_or(uri);
    let authority = rest.split('/').next().unwrap_or(rest);
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or(v6)
    } else {
        authority.rsplit_once(':').map(|(h, _)| h).unwrap_or(authority)
    };
    host.trim_end_matches('.').to_ascii_lowercase()
}

fn clean(s: &str) -> String {
    // ippfind prints an unknown key as the empty string or the key itself.
    let s = s.trim();
    if s.starts_with('{') && s.ends_with('}') { String::new() } else { s.to_string() }
}

/// What two printer URIs are compared on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UriParts {
    pub host: String,
    pub port: u16,
    pub resource: String,
}

impl UriParts {
    pub fn parse(uri: &str) -> Option<Self> {
        let (scheme, rest) = uri.split_once("://")?;
        let default_port = match scheme {
            "ipp" | "ipps" | "http" | "https" => 631,
            _ => return None,
        };
        let (authority, resource) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let authority = authority.rsplit('@').next().unwrap_or(authority);
        let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
            let (h, after) = v6.split_once(']')?;
            (h.to_string(), after.strip_prefix(':').and_then(|p| p.parse().ok()).unwrap_or(default_port))
        } else {
            match authority.rsplit_once(':') {
                Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => (h.to_string(), p.parse().ok()?),
                _ => (authority.to_string(), default_port),
            }
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let host = if is_local_host(&host) { "localhost".to_string() } else { host };
        Some(UriParts { host, port, resource: resource.split('?').next().unwrap_or("/").to_string() })
    }
}

fn is_local_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1") {
        return true;
    }
    // This computer's own mDNS name (ipp-usb and simulators announce it).
    local_names().contains(&h)
}

fn local_names() -> HashSet<String> {
    let mut names = HashSet::new();
    if let Ok(name) = std::fs::read_to_string("/etc/hostname") {
        let name = name.trim().to_ascii_lowercase();
        if !name.is_empty() {
            names.insert(format!("{name}.local"));
            names.insert(name);
        }
    }
    names
}

/// The service name of a `dnssd://Name._ipp._tcp.local/...` queue URI.
pub fn dnssd_name(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("dnssd://")?;
    let service = rest.split('/').next()?;
    let name = service.split("._ipp").next()?;
    Some(percent_decode(name))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Leave out what an existing queue already prints to (`device_uri`s).
pub fn not_added(found: Vec<Found>, queues: &[String]) -> Vec<Found> {
    let parts: Vec<UriParts> = queues.iter().filter_map(|u| UriParts::parse(u)).collect();
    let names: Vec<String> = queues.iter().filter_map(|u| dnssd_name(u)).collect();
    found
        .into_iter()
        .filter(|f| {
            let p = UriParts::parse(&f.uri);
            !names.contains(&f.name) && !p.is_some_and(|p| parts.iter().any(|q| q.host == p.host && q.port == p.port && q.resource == p.resource))
        })
        .collect()
}

/// Browse the network for IPP printers (blocks for [`LISTEN`]).
pub fn browse() -> Result<Vec<Found>, String> {
    let secs = LISTEN.as_secs().to_string();
    let output = Command::new("ippfind")
        .args(["_ipp._tcp,_print", "_ipps._tcp,_print", "-T", &secs, "--exec", "/usr/bin/printf", "%s\\t%s\\t%s\\t%s\\t%s\\n", "{}", "{service_name}", "{txt_ty}", "{txt_note}", "{txt_UUID}", ";"])
        .output()
        .map_err(|e| format!("cannot look for printers (ippfind): {e}"))?;
    Ok(parse(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipp_and_ipps_of_one_printer_are_one() {
        let out = "ipp://office.local:631/ipp/print\tOffice HP\tHP OfficeJet 8010\tHall\tABC\n\
                   ipps://office.local:443/ipp/print\tOffice HP\tHP OfficeJet 8010\tHall\tabc\n\
                   ipp://lab.local:631/ipp/print\tLab\t{txt_ty}\t\t\n\
                   junk line\n";
        let found = parse(out);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].uri, "ipps://office.local:443/ipp/print");
        assert_eq!(found[0].make_model, "HP OfficeJet 8010");
        assert_eq!(found[1].make_model, "");
    }

    #[test]
    fn uris_compare_by_host_port_and_resource() {
        let a = UriParts::parse("ipp://Office.local.:631/ipp/print").unwrap();
        let b = UriParts::parse("ipp://office.local/ipp/print").unwrap();
        assert_eq!(a, b);
        let c = UriParts::parse("ipp://127.0.0.1:8631/ipp/print").unwrap();
        assert_eq!(c.host, "localhost");
        assert_eq!(UriParts::parse("ipp://[fe80::1]:8631/x").unwrap().port, 8631);
    }

    #[test]
    fn added_printers_are_left_out() {
        let found = parse("ipp://office.local:631/ipp/print\tOffice HP\t\t\t\nipp://lab.local:631/ipp/print\tLab Printer\t\t\t\nipp://hall.local:631/ipp/print\tHall\t\t\t\n");
        let queues = vec![
            "ipp://office.local/ipp/print".to_string(),
            "dnssd://Lab%20Printer._ipp._tcp.local/?uuid=1".to_string(),
        ];
        let left = not_added(found, &queues);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].name, "Hall");
    }
}
