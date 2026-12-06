//! Which GPU the server's children render and compute on.
//!
//! On a dual-GPU machine whose panel runs on the integrated GPU (a 16-inch
//! T2 MacBook Pro after `scripts/install-t2-igd.sh`), Mesa hands every
//! OpenGL and Vulkan program the integrated GPU first. Local models, games
//! and GPU previews want the discrete one. The server starts all of them
//! (process plugins, image/song generation, Qwen3 TTS, scripts), and the
//! desktop shell is started elsewhere (the session script), so exporting the
//! discrete GPU in the server's own environment once, before any thread or
//! child exists, covers every child without touching them one by one.
//!
//! The variables only choose a device: a child that never opens the GPU does
//! not wake the discrete one, so it still idles.
//!
//! - `DRI_PRIME=pci-DDDD_BB_DD_F`: OpenGL (Mesa) renders on that device.
//! - `MESA_VK_DEVICE_SELECT=vvvv:dddd`: Mesa's device-select layer lists it
//!   first for Vulkan (ggml, Godot, wgpu).
//!
//! Nothing is set when the panel already runs on the discrete GPU, when
//! there is a single GPU, or when the variable is already in the environment.

use std::fs;
use std::path::Path;

const PCI_DEVICES: &str = "/sys/bus/pci/devices";

#[derive(Debug, Clone, PartialEq, Eq)]
struct Gpu {
    /// PCI address, `0000:03:00.0`.
    address: String,
    vendor: u16,
    device: u16,
    boot_vga: bool,
}

/// The discrete GPU to prefer, when the panel is on another one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscreteGpu {
    pub dri_prime: String,
    pub vk_device_select: String,
}

const VENDOR_INTEL: u16 = 0x8086;

/// Export the discrete GPU for every child of this process. Call it first
/// in `main`, while the process is still single-threaded.
pub fn prefer_discrete_gpu() {
    let Some(gpu) = discrete_gpu(Path::new(PCI_DEVICES)) else { return };
    if std::env::var_os("DRI_PRIME").is_none() {
        std::env::set_var("DRI_PRIME", &gpu.dri_prime);
    }
    if std::env::var_os("MESA_VK_DEVICE_SELECT").is_none() {
        std::env::set_var("MESA_VK_DEVICE_SELECT", &gpu.vk_device_select);
    }
}

/// The variables `prefer_discrete_gpu` exports on this machine, if any.
pub fn discrete_gpu(root: &Path) -> Option<DiscreteGpu> {
    pick(&display_devices(root))
}

fn pick(gpus: &[Gpu]) -> Option<DiscreteGpu> {
    // The panel's GPU is the boot VGA device; it must be the integrated one.
    let panel = gpus.iter().find(|g| g.boot_vga)?;
    if panel.vendor != VENDOR_INTEL {
        return None;
    }
    let discrete = gpus.iter().find(|g| !g.boot_vga && g.vendor != VENDOR_INTEL)?;
    Some(DiscreteGpu {
        dri_prime: format!("pci-{}", discrete.address.replace([':', '.'], "_")),
        vk_device_select: format!("{:04x}:{:04x}", discrete.vendor, discrete.device),
    })
}

fn display_devices(root: &Path) -> Vec<Gpu> {
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut gpus: Vec<Gpu> = entries
        .flatten()
        .filter_map(|entry| read_gpu(&entry.path()))
        .collect();
    gpus.sort_by(|a, b| a.address.cmp(&b.address));
    gpus
}

fn read_gpu(dir: &Path) -> Option<Gpu> {
    // Class 0x03xxxx: VGA, 3D or other display controller.
    let class = read_hex(&dir.join("class"))?;
    if class >> 16 != 0x03 {
        return None;
    }
    Some(Gpu {
        address: dir.file_name()?.to_string_lossy().into_owned(),
        vendor: read_hex(&dir.join("vendor"))? as u16,
        device: read_hex(&dir.join("device"))? as u16,
        boot_vga: fs::read_to_string(dir.join("boot_vga")).map(|s| s.trim() == "1").unwrap_or(false),
    })
}

fn read_hex(path: &Path) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    u32::from_str_radix(text.trim().trim_start_matches("0x"), 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpu(address: &str, vendor: u16, device: u16, boot_vga: bool) -> Gpu {
        Gpu { address: address.into(), vendor, device, boot_vga }
    }

    #[test]
    fn panel_on_intel_prefers_the_radeon() {
        let gpus = [gpu("0000:00:02.0", 0x8086, 0x3e9b, true), gpu("0000:03:00.0", 0x1002, 0x7340, false)];
        assert_eq!(
            pick(&gpus),
            Some(DiscreteGpu {
                dri_prime: "pci-0000_03_00_0".into(),
                vk_device_select: "1002:7340".into(),
            })
        );
    }

    #[test]
    fn panel_on_the_radeon_sets_nothing() {
        let gpus = [gpu("0000:00:02.0", 0x8086, 0x3e9b, false), gpu("0000:03:00.0", 0x1002, 0x7340, true)];
        assert_eq!(pick(&gpus), None);
    }

    #[test]
    fn a_single_gpu_sets_nothing() {
        assert_eq!(pick(&[gpu("0000:00:02.0", 0x8086, 0x3e9b, true)]), None);
        assert_eq!(pick(&[gpu("0000:03:00.0", 0x1002, 0x7340, true)]), None);
    }

    #[test]
    fn reads_display_devices_from_sysfs() {
        let root = std::env::temp_dir().join(format!("shiny-gpu-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for (addr, class, vendor, device, boot) in [
            ("0000:00:02.0", "0x030000", "0x8086", "0x3e9b", "1"),
            ("0000:03:00.0", "0x030000", "0x1002", "0x7340", "0"),
            ("0000:03:00.1", "0x040300", "0x1002", "0xab38", "0"),
        ] {
            let dir = root.join(addr);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("class"), class).unwrap();
            fs::write(dir.join("vendor"), vendor).unwrap();
            fs::write(dir.join("device"), device).unwrap();
            fs::write(dir.join("boot_vga"), boot).unwrap();
        }
        let found = discrete_gpu(&root).unwrap();
        assert_eq!(found.dri_prime, "pci-0000_03_00_0");
        assert_eq!(found.vk_device_select, "1002:7340");
        let _ = fs::remove_dir_all(&root);
    }
}
