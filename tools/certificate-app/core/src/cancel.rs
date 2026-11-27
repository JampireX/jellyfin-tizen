//! Cancellation from the UI.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use crate::message::{Error, Result};

const POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// `Err(cancelled)` once cancelled.
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(Error::cancelled()) } else { Ok(()) }
    }
}

/// Run a blocking job (an HTTP request) on its own thread and stop waiting for it when cancelled.
/// Nothing is written before all requests are done, so an abandoned request is harmless.
pub fn run_cancellable<T, F>(cancel: &CancelToken, job: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    cancel.check()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("request".into())
        .spawn(move || {
            let _ = sender.send(job());
        })
        .map_err(Error::internal)?;

    loop {
        match receiver.recv_timeout(POLL) {
            Ok(result) => return result,
            Err(mpsc::RecvTimeoutError::Timeout) => cancel.check()?,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(Error::internal("the request thread ended")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_the_result() {
        assert_eq!(run_cancellable(&CancelToken::new(), || Ok(42)).unwrap(), 42);
    }

    #[test]
    fn cancel_stops_waiting() {
        let cancel = CancelToken::new();
        let other = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            other.cancel();
        });
        let started = std::time::Instant::now();
        let result = run_cancellable(&cancel, || {
            std::thread::sleep(Duration::from_secs(5));
            Ok(())
        });
        assert!(result.unwrap_err().is_cancelled());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_panicking_job_is_an_error() {
        let result: Result<()> = run_cancellable(&CancelToken::new(), || panic!("boom"));
        assert_eq!(result.unwrap_err().code(), "internal");
    }
}
