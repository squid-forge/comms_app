//! Test launcher. Run only with stdout redirected to the measurement process.

use std::{
    env,
    io::{self, Write},
};

fn main() -> io::Result<()> {
    let url = env::args()
        .nth(1)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing browser launch URL"))?;
    writeln!(io::stdout().lock(), "secure-comms-measurement={url}")
}
