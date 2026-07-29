plugins {
    id("com.android.library")
}

// Vendored from Termux (Apache 2.0), unmodified. This is the renderer and the
// input handling — including the IME behaviour that a browser cannot be made to
// obey, which is the reason this app is native at all.
android {
    namespace = "com.termux.view"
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
    api(project(":terminal-emulator"))
}
