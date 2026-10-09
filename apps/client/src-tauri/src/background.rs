//! Process-private Android service hooks. No credentials, paths, or IPC input.
// Exported symbol names are the only unsafe declarations; no unsafe operations.
use jni::{
    JNIEnv,
    objects::JClass,
    sys::{JNI_FALSE, JNI_TRUE, jboolean},
};
use std::sync::atomic::Ordering;

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_securecomms_client_MessagingService_setBackgroundActive(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    enabled: jboolean,
) {
    super::BACKGROUND_MESSAGING.store(enabled == JNI_TRUE, Ordering::Release);
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_securecomms_client_MessagingService_shutdownBackend(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jboolean {
    // Never unwind across JNI. An unresolved shutdown retains its owner and
    // notification; it must not silently claim that networking has stopped.
    match std::panic::catch_unwind(|| super::process_backend().shutdown()) {
        Ok(Ok(())) => JNI_TRUE,
        _ => JNI_FALSE,
    }
}
