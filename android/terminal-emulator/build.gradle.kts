plugins {
    id("com.android.library")
}

// Vendored from Termux (Apache 2.0), minus JNI.java and the NDK build that came
// with it: upstream opens a pty locally, and this app's pty is on the other end
// of a WebSocket. See TerminalSession for the one file that was rewritten.
android {
    namespace = "com.termux.emulator"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.annotation:annotation:1.9.0")
}
