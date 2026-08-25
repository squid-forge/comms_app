package io.crates.keyring

import android.content.Context

/**
 * Publishes the process application context to the Rust `ndk-context` crate.
 *
 * The Android credential store and Iroh both consume that shared context. It
 * must be installed before Tauri starts the Rust application, and the upstream
 * keyring bridge retains a JNI global reference for the process lifetime.
 */
class Keyring {
  companion object {
    init {
      System.loadLibrary("secure_comms_client_tauri")
    }

    external fun initializeNdkContext(context: Context)
  }
}
