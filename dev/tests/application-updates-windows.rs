// Standalone future executable for the Windows updater integration test.
use std::io::{BufRead, BufReader, Error, ErrorKind, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{self, Command};
use std::time::Duration;
use std::{env, path::Path};

#[link(name = "kernel32")]
extern "system" {
    fn CreateEventW(attr: usize, manual: i32, initial: i32, name: *const u16) -> usize;
    fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> usize;
    fn SetEvent(handle: usize) -> i32;
    fn CloseHandle(handle: usize) -> i32;
    fn WaitForSingleObject(handle: usize, timeout: u32) -> u32;
}

const VERSION: &str = env!("FIXTURE_VERSION");
const MODE: &str = env!("FIXTURE_MODE");

// The real installer owns install.json. Use the same independent JSON reader
// as the Unix fixture, without linking the client or any of its dependencies.
const RECORD: &str = r#"
import json, os, sys
from pathlib import Path
pid, version, mode, *argv = sys.argv[1:]
data = Path(argv[argv.index('--data-dir')+1])
assert '--isolated' in argv and (data/'fixture-only').is_file()
journal = data/'updates'/'install.json'
j = json.loads(journal.read_text(encoding='utf-8'))
assert j['version'] == version
if mode == 'post-launch-fail':
    (data/'format.json').write_text('{"version":999}', encoding='utf-8')
else:
    j['status'] = 'installed'
    journal.write_text(json.dumps(j), encoding='utf-8')
receipt = dict(pid=int(pid), argv=argv, cwd=os.getcwd(), sentinel=os.environ.get('FEEDTORRENT_UPDATE_SENTINEL'))
(data/'fixture-restarted.json').write_text(json.dumps(receipt), encoding='utf-8')
print(json.dumps(dict(current=version, instance='future-'+pid, phase='idle',
    completed=dict(operation=j['operation'], version=version, status=j['status'], recovery=j['backup']))))
"#;

fn respond(mut stream: TcpStream, updates: &str) -> Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut lines = BufReader::new(&stream).lines();
    let request = lines.next().transpose()?.unwrap_or_default();
    for line in lines {
        if line?.is_empty() {
            break;
        }
    }
    let body = match request.split_whitespace().nth(1) {
        Some("/api/snapshot") => r#"{"ready":true}"#,
        Some("/api/updates") => updates,
        _ => "{}",
    };
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: fixture=ready; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    )
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("feedtorrent {VERSION}");
        return Ok(());
    }
    assert!(args.iter().any(|a| a == "--isolated"));
    let value = |key: &str| &args[args.iter().position(|a| a == key).unwrap() + 1];
    let data = Path::new(value("--data-dir"));
    let probe = data.parent().and_then(Path::file_name) == Some(std::ffi::OsStr::new("probe"));
    let pid = process::id();
    let _profile;
    let updates = if probe {
        assert!(env::var_os("FEEDTORRENT_UPDATE_TEST_ORIGIN").is_none());
        assert!(env::var_os("FEEDTORRENT_UPDATE_TEST_CA").is_none());
        if MODE == "probe-fail" {
            process::exit(23);
        }
        "{}".into()
    } else {
        _profile = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(data.join("instance.lock"))?;
        _profile.try_lock().expect("profile handed off");
        let output = Command::new("python")
            .args(["-c", RECORD, &pid.to_string(), VERSION, MODE])
            .args(&args)
            .output()?;
        assert!(output.status.success(), "{:?}", output.stderr);
        if MODE == "post-launch-fail" {
            process::exit(24);
        }
        let signal = env::var("FEEDTORRENT_UPDATE_READY_EVENT").unwrap();
        let name: Vec<_> = format!("{signal}\0").encode_utf16().collect();
        let ready = unsafe { OpenEventW(2, 0, name.as_ptr()) };
        if ready == 0 || unsafe { SetEvent(ready) } == 0 {
            return Err(Error::last_os_error());
        }
        unsafe { CloseHandle(ready) };
        String::from_utf8(output.stdout).unwrap()
    };

    let name: Vec<_> = format!("Local\\FeedTorrent-Isolated-Quit-{pid}\0")
        .encode_utf16()
        .collect();
    let quit = unsafe { CreateEventW(0, 1, 0, name.as_ptr()) };
    if quit == 0 {
        return Err(Error::last_os_error());
    }
    let port = value("--http-port").parse::<u16>().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    listener.set_nonblocking(true)?;
    if probe {
        println!("FeedTorrent http://{}/", listener.local_addr()?);
        std::io::stdout().flush()?;
    }
    loop {
        match unsafe { WaitForSingleObject(quit, 20) } {
            0 => break,
            258 => (),
            _ => return Err(Error::last_os_error()),
        }
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false)?;
                respond(stream, &updates)?;
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => (),
            Err(e) => return Err(e),
        }
    }
    unsafe { CloseHandle(quit) };
    if probe && MODE == "exec-fail" {
        assert_eq!(
            env::var("FEEDTORRENT_UPDATE_SENTINEL").unwrap(),
            "preserved"
        );
        let binary = env::current_exe()?.canonicalize()?;
        let stage = binary.parent().unwrap().parent().unwrap();
        assert_eq!(env::current_dir()?.canonicalize()?, stage.join("probe"));
        assert!(stage
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".feedtorrent-update-"));
        // Keep the bytes readable for verification, but deny execution after
        // the successful probe. A rename on this volume preserves the ACL.
        let result = Command::new("icacls.exe")
            .arg(binary)
            .args(["/deny", "*S-1-1-0:(X)"])
            .output()?;
        assert!(result.status.success(), "{:?}", result.stderr);
    }
    Ok(())
}
