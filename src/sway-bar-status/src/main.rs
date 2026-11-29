//! sway-bar-status
//!
//! simple statusbar for sway written in rust
//! this file is full of disgusting safety violations ;D

mod config;
use config::Config;

use glob::glob;
use mpd::Client as MpdClient;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Write, stdout},
    path::PathBuf,
    process::Command,
    thread,
    time::{Duration, Instant},
};

const UPDATE_RATE_MS: Duration = Duration::from_millis(1000);
const BATTERY_UPDATE_RATE: u32 = 20000 / UPDATE_RATE_MS.as_millis() as u32;
const BACKLIGHT_UPDATE_RATE: u32 = 20000 / UPDATE_RATE_MS.as_millis() as u32;

const MEMINFO_FILE: &str = "/proc/meminfo";
const MEMORY_UPDATE_RATE: u32 = 5000 / UPDATE_RATE_MS.as_millis() as u32;

const DRIVES_PATH: &str = "/dev/disk/by-label/";
const DRIVES_UPDATE_RATE: u32 = 10000 / UPDATE_RATE_MS.as_millis() as u32;
const DRIVES_UPDATES_PER_CYCLE: u32 = 10; // in units of UPDATE_RATE_MS

const TRACK_UPDATE_RATE: u32 = 5000 / UPDATE_RATE_MS.as_millis() as u32;
const TRACK_UPDATE_RATE_ACTIVE: u32 = 1000 / UPDATE_RATE_MS.as_millis() as u32;

struct Status {
    pub last_update_time: Instant,
    loop_num: u32,

    time: String,

    has_bat: bool,
    battery: String,
    bat_cap_file: String,
    bat_stat_file: String,

    has_bl: bool,
    backlight: String,
    bl_max: u32,
    bl_lvl_file: String,

    memory: String,

    drives: String,
    drives_max_length: usize,
    drives_vec: Vec<PathBuf>,
    drives_rename: HashMap<String, String>,

    has_track: bool,
    track_server: String,
    track_client: Option<MpdClient>,
    track: String,
}

impl Status {
    fn new(cfg: Config) -> Status {
        // select the first battery
        let mut has_bat = false;
        let mut bat_selection = "".to_string();
        match cfg.battery {
            Some(b) => {
                bat_selection = b;
                has_bat = true
            }
            None => {
                for path in glob("/sys/class/power_supply/BAT*")
                    .unwrap()
                    .filter_map(Result::ok)
                {
                    bat_selection = format!("{}", path.display());
                    has_bat = true;
                    break;
                }
            }
        }

        // select the first backlight
        let mut has_bl = false;
        let mut bl_selection = "".to_string();
        let mut bl_max: u32 = 0;
        for backlight in glob("/sys/class/backlight/*").unwrap() {
            if let Ok(path) = backlight {
                bl_selection = format!("{}", path.display());
                let mut max =
                    fs::read_to_string(format!("{}/max_brightness", bl_selection.clone())).unwrap();
                max.pop();
                bl_max = max.parse::<u32>().unwrap();
                has_bl = true;
                break;
            }
        }

        // build list of drives
        let mut drives_vec = Vec::<PathBuf>::new();
        let mut drives_max_length = 0;
        let drives_rename = cfg.drive_rename.unwrap_or_default();
        let bl = cfg.drive_blacklist.unwrap_or_default();
        for drive in glob(format!("{}/*", DRIVES_PATH).as_str()).unwrap() {
            let d = drive.unwrap();
            let dstr = d.as_path().to_str().unwrap();
            let dname = &dstr[DRIVES_PATH.len()..];
            if !bl.iter().any(|s| dname == s) {
                let len = match drives_rename.get(dname) {
                    Some(s) => s.len(),
                    None => dstr.len(),
                };
                if len > drives_max_length {
                    drives_max_length = len
                }
                drives_vec.push(d);
            }
        }
        drives_max_length = drives_max_length.saturating_sub(DRIVES_PATH.len());

        // mpd
        let track_server = cfg.mpd_server.unwrap_or("127.0.0.1:6600".to_string());

        // build status settings
        let mut status = Status {
            last_update_time: Instant::now(),
            loop_num: 1,

            time: "".into(),

            has_bat,
            battery: String::new(),
            bat_cap_file: format!("{}/capacity", bat_selection),
            bat_stat_file: format!("{}/status", bat_selection),

            has_bl,
            backlight: String::new(),
            bl_max,
            bl_lvl_file: format!("{}/brightness", bl_selection),

            memory: String::new(),

            drives: String::new(),
            drives_max_length,
            drives_vec,
            drives_rename,

            has_track: false,
            track_server,
            track_client: None,
            track: String::new(),
        };
        status.update_time();
        if has_bat {
            status.update_battery();
        }
        if has_bl {
            status.update_backlight();
        }
        status.update_memory();
        status.update_drives();
        status.update_track();
        status
    }

    // current time. ex: 1970-01-01 00:00:00
    fn update_time(&mut self) {
        self.time = chrono::Local::now().format("%F %H:%M:%S").to_string();
    }

    // battery charge. ex: =42%
    fn update_battery(&mut self) {
        // sysfs can sometimes not be readable i think
        let Ok(mut cap) = fs::read_to_string(&self.bat_cap_file) else {
            return;
        };
        cap.pop(); // remove newline
        if cap == "100" {
            cap = "MAX".into();
        } else {
            cap = format!("{cap:02}%");
        }

        let Ok(mut stat) = fs::read_to_string(&self.bat_stat_file) else {
            return;
        };
        stat.pop(); // remove newline

        self.battery = format!(
            "{stat}{cap}",
            stat = match stat.as_str() {
                "Charging" => "^",
                "Discharging" => "v",
                _ => "=",
            }
        );
    }

    // backlight brightness. ex: *69%
    fn update_backlight(&mut self) {
        // sysfs not always available
        let Ok(mut lvl_s) = fs::read_to_string(&self.bl_lvl_file) else {
            return;
        };
        lvl_s.pop();
        let Ok(lvl) = lvl_s.parse::<u32>() else {
            return;
        };

        if lvl == self.bl_max {
            self.backlight = "*MAX".into();
        } else {
            self.backlight = format!("*{:02}%", 100 * lvl / self.bl_max);
        }
    }

    // memory usage. ex: 1.2Gi
    fn update_memory(&mut self) {
        let mem_active_mb: f32;
        {
            // 9th line of meminfo is Active(anon) in kb
            let f = File::open(MEMINFO_FILE).unwrap();
            let mut lines = BufReader::new(f).lines().skip(8).peekable();
            let mem_active_s = match lines.peek().unwrap() {
                Ok(s) => s,
                Err(_) => unreachable!(),
            };
            mem_active_mb = mem_active_s
                .split_whitespace()
                .skip(1)
                .peekable()
                .peek()
                .unwrap()
                .parse::<f32>()
                .unwrap()
                / 1024.0;
        }
        if mem_active_mb > 999.0 {
            self.memory = format!("#{:.01}Gi", mem_active_mb / 1024.0);
        } else {
            self.memory = format!("#{:.0}Mi", mem_active_mb);
        }
    }

    // storage usage. ex: HOME 21%
    // TODO use syscasll instead of df
    fn update_drives(&mut self) {
        if self.drives_vec.is_empty() {
            // udev may still populating by-label
            return;
        }
        let i: usize = (self.loop_num / DRIVES_UPDATES_PER_CYCLE) as usize % self.drives_vec.len();
        let drive = self.drives_vec.get(i).unwrap().as_path();
        let drive_use = String::from_utf8(
            Command::new("/usr/bin/df")
                .arg("-h")
                .arg("--output=pcent")
                .arg(drive)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        let Some(drive_use) = drive_use.lines().nth(1) else {
            return;
        }; // df failed somehow?
        let mut dstr = drive.file_name().unwrap().to_str().unwrap();
        if let Some(rn) = self.drives_rename.get(dstr) {
            dstr = rn
        }
        self.drives = format!(
            "{: <1$}{pcent}",
            dstr.to_lowercase(),
            self.drives_max_length,
            pcent = drive_use,
        );
    }

    // now playing. ex: Touhiron 3:04/4:35 [19%]
    fn update_track(&mut self) {
        if self.track_client.is_none() {
            // try reconnecting every update until it works lolmao
            eprintln!("attempting to connect to MPD...");
            self.track_client = MpdClient::connect(&self.track_server).ok();
            self.has_track = false;
            return;
        }

        let tcl = self.track_client.as_mut().unwrap();
        match tcl.status() {
            Ok(status) => {
                if status.state != mpd::status::State::Play {
                    self.has_track = false;
                    return;
                }
                self.has_track = true;
                let Some(Some(song)) = tcl.currentsong().ok() else {
                    self.has_track = false;
                    return;
                }; // not atomic but rare enough to not care(?)
                let artist = song.artist.unwrap_or("Unknown Artist".into());
                let track = song.title.unwrap_or("Unknown Track".into());
                let Some((position, end)) = status.time else {
                    self.has_track = false;
                    return;
                }; // duration somehow not known yet
                let vol = match status.volume {
                    100 => "MAX".to_string(),
                    _ => format!("{:0>2}%", status.volume),
                };
                self.track = format!(
                    "{artist} - {track} {pm}:{ps:0>2}/{em}:{es:0>2} [{vol}]",
                    pm = position.as_secs() / 60,
                    ps = position.as_secs() % 60,
                    em = end.as_secs() / 60,
                    es = end.as_secs() % 60,
                );
            }
            Err(_) => {
                self.has_track = false;
                self.track_client = None; // new connection will be established on next update
            }
        }
    }

    // update according to preferred refresh rate
    fn update(&mut self) {
        self.last_update_time = Instant::now();
        self.loop_num += 1;

        self.update_time();
        if self.has_bat && self.loop_num.is_multiple_of(BATTERY_UPDATE_RATE) {
            self.update_battery();
        }
        if self.has_bl && self.loop_num.is_multiple_of(BACKLIGHT_UPDATE_RATE) {
            self.update_backlight();
        }
        if self.loop_num.is_multiple_of(MEMORY_UPDATE_RATE) {
            self.update_memory();
        }
        if self.loop_num.is_multiple_of(DRIVES_UPDATE_RATE) {
            self.update_drives();
        }
        if self.loop_num.is_multiple_of(TRACK_UPDATE_RATE)
            || (self.has_track && self.loop_num.is_multiple_of(TRACK_UPDATE_RATE_ACTIVE))
        {
            self.update_track();
        }
    }

    // print out current status
    fn print(&self) {
        if self.has_track {
            print!("{} | ", self.track);
        }
        print!("{} | {} | ", self.drives, self.memory);
        if self.has_bl {
            print!("{} | ", self.backlight);
        }
        if self.has_bat {
            print!("{} | ", self.battery);
        }
        println!("{}", self.time);
        let _ = stdout().flush();
    }
}

// loop
fn main() {
    // TODO wait to align to exact second if possible
    let config = Config::get_config();
    let mut status = Status::new(config);

    loop {
        status.print();
        //thread::sleep_until(status.last_update_time + UPDATE_RATE_MS);
        thread::sleep(UPDATE_RATE_MS.saturating_sub(Instant::now() - status.last_update_time));
        status.update();
    }
}
