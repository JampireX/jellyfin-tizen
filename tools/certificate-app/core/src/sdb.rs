//! A minimal sdb client: reads the DUID of a TV in Developer Mode over tcp/26101 (port of `sdb.py`).
//!
//! sdb is adb's wire protocol with Samsung's version number. Only the services needed here are used:
//! `capability:` (to choose the DUID command) and `shell:`. The TV accepts connections only from its
//! Host PC IP (Apps -> 12345 on the TV).

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::duid;
use crate::message::{Error, Result};

pub const PORT: u16 = 26101;
pub const VERSION: u32 = 0x0010_0000; // Samsung's, not adb's 0x01000000
pub const MAX_PAYLOAD: u32 = 256 * 1024;
pub const TIMEOUT: Duration = Duration::from_secs(20);

pub const CNXN: u32 = 0x4E58_4E43;
pub const OPEN: u32 = 0x4E45_504F;
pub const OKAY: u32 = 0x5941_4B4F;
pub const WRTE: u32 = 0x4554_5257;
pub const CLSE: u32 = 0x4553_4C43;
pub const AUTH: u32 = 0x4854_5541;

pub const HEADER_SIZE: usize = 24;

/// An sdb packet: the 24 byte little-endian header and the payload.
pub fn packet(command: u32, arg0: u32, arg1: u32, payload: &[u8]) -> Vec<u8> {
    let checksum = payload.iter().fold(0u32, |sum, &byte| sum.wrapping_add(u32::from(byte)));
    let mut data = Vec::with_capacity(HEADER_SIZE + payload.len());
    for value in [command, arg0, arg1, payload.len() as u32, checksum, command ^ 0xFFFF_FFFF] {
        data.extend_from_slice(&value.to_le_bytes());
    }
    data.extend_from_slice(payload);
    data
}

fn is_timeout(err: &io::Error) -> bool {
    matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)
}

pub struct Connection {
    stream: TcpStream,
    next_id: u32,
}

impl Connection {
    pub fn open(host: &str, port: u16, timeout: Duration) -> Result<Self> {
        let host = host.trim();
        if host.is_empty() {
            return Err(Error::new("sdb.no_host"));
        }

        let connect_error = |detail: &dyn std::fmt::Display| {
            Error::new("sdb.connect").with("host", host).with("port", port).with("detail", detail)
        };

        let addrs: Vec<SocketAddr> = (host, port).to_socket_addrs().map_err(|err| connect_error(&err))?.collect();
        let mut last: Option<io::Error> = None;
        let mut stream = None;
        for addr in &addrs {
            match TcpStream::connect_timeout(addr, timeout) {
                Ok(connected) => {
                    stream = Some(connected);
                    break;
                }
                Err(err) => last = Some(err),
            }
        }
        let stream = match (stream, last) {
            (Some(stream), _) => stream,
            (None, Some(err)) => return Err(connect_error(&err)),
            (None, None) => return Err(connect_error(&"no address")),
        };

        stream
            .set_read_timeout(Some(timeout))
            .and_then(|()| stream.set_write_timeout(Some(timeout)))
            .map_err(|err| connect_error(&err))?;
        let _ = stream.set_nodelay(true);

        let mut conn = Self { stream, next_id: 1 };
        conn.handshake()?;
        Ok(conn)
    }

    fn handshake(&mut self) -> Result<()> {
        self.send(CNXN, VERSION, MAX_PAYLOAD, b"host::\0")?;

        let (command, _, _, _) = self.read()?;

        if command == AUTH {
            return Err(Error::new("sdb.auth"));
        }
        if command != CNXN {
            return Err(Error::new("sdb.handshake"));
        }
        Ok(())
    }

    fn send(&mut self, command: u32, arg0: u32, arg1: u32, payload: &[u8]) -> Result<()> {
        self.stream.write_all(&packet(command, arg0, arg1, payload)).map_err(|err| {
            if is_timeout(&err) {
                Error::new("sdb.timeout")
            } else {
                Error::new("sdb.closed_detail").with("detail", err)
            }
        })
    }

    fn recv_exact(&mut self, size: usize) -> Result<Vec<u8>> {
        let mut data = vec![0u8; size];
        let mut filled = 0;

        while filled < size {
            match self.stream.read(&mut data[filled..]) {
                Ok(0) => return Err(Error::new("sdb.closed")),
                Ok(count) => filled += count,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) if is_timeout(&err) => return Err(Error::new("sdb.timeout")),
                Err(err) => return Err(Error::new("sdb.closed_detail").with("detail", err)),
            }
        }

        Ok(data)
    }

    fn read(&mut self) -> Result<(u32, u32, u32, Vec<u8>)> {
        let header = self.recv_exact(HEADER_SIZE)?;
        let field = |index: usize| {
            u32::from_le_bytes([header[index * 4], header[index * 4 + 1], header[index * 4 + 2], header[index * 4 + 3]])
        };
        let (command, arg0, arg1, length, magic) = (field(0), field(1), field(2), field(3), field(5));

        if magic != command ^ 0xFFFF_FFFF || length > MAX_PAYLOAD {
            return Err(Error::new("sdb.invalid"));
        }

        let payload = if length > 0 { self.recv_exact(length as usize)? } else { Vec::new() };
        Ok((command, arg0, arg1, payload))
    }

    /// Open a service and return everything it writes until it closes.
    pub fn service(&mut self, name: &str) -> Result<Vec<u8>> {
        let local = self.next_id;
        self.next_id += 1;
        let mut open = name.as_bytes().to_vec();
        open.push(0);
        self.send(OPEN, local, 0, &open)?;

        let mut remote = None;
        let mut output = Vec::new();

        loop {
            let (command, arg0, arg1, payload) = self.read()?;

            if arg1 != local {
                continue; // another stream
            }

            match command {
                OKAY => remote = Some(arg0),
                WRTE => {
                    output.extend_from_slice(&payload);
                    self.send(OKAY, local, arg0, &[])?;
                }
                CLSE => {
                    if remote.is_none() {
                        let service = name.split(':').next().unwrap_or(name);
                        return Err(Error::new("sdb.refused").with("service", service));
                    }
                    self.send(CLSE, local, arg0, &[])?;
                    return Ok(output);
                }
                _ => {}
            }
        }
    }

    pub fn capability(&mut self) -> Result<std::collections::BTreeMap<String, String>> {
        let mut data = self.service("capability:")?;
        // A uint16 little-endian byte count, then `key:value` lines
        if data.len() >= 2 {
            let size = usize::from(u16::from_le_bytes([data[0], data[1]]));
            if size <= data.len() - 2 {
                data = data[2..2 + size].to_vec();
            }
        }
        Ok(duid::parse_capability(&String::from_utf8_lossy(&data)))
    }

    pub fn shell(&mut self, command: &str) -> Result<String> {
        let output = self.service(&format!("shell:{command}"))?;
        Ok(String::from_utf8_lossy(&output).into_owned())
    }
}

/// Read the DUID of the TV at `host`.
pub fn read_duid(host: &str, port: u16, timeout: Duration) -> Result<String> {
    let mut conn = Connection::open(host, port, timeout)?;
    let capability = conn.capability()?;
    let command = duid::command_for(&capability);
    duid::from_output(&conn.shell(command)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_header() {
        let data = packet(OPEN, 1, 0, b"ab\0");
        assert_eq!(data.len(), 27);
        assert_eq!(&data[..4], &OPEN.to_le_bytes());
        assert_eq!(&data[12..16], &3u32.to_le_bytes());
        assert_eq!(&data[16..20], &(u32::from(b'a') + u32::from(b'b')).to_le_bytes());
        assert_eq!(&data[20..24], &(OPEN ^ 0xFFFF_FFFF).to_le_bytes());
    }

    #[test]
    fn empty_host_is_an_error() {
        assert_eq!(read_duid("  ", PORT, TIMEOUT).unwrap_err().code(), "sdb.no_host");
    }
}
