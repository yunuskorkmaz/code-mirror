plugins {
    id("com.android.application")
}

android {
    namespace = "dev.codemirror.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.codemirror.app"
        // Android 8. The app is a WebView and a keyboard; nothing here needs newer,
        // and an older floor would mean shipping a WebView too old for xterm.
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    // Off by default since AGP 8; needed for BuildConfig.DEBUG, which gates the
    // IME key logging.
    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    // The side panel. Same shape as the web client's `⋯` drawer: the four things
    // used constantly stay out, everything else lives behind one gesture.
    implementation("androidx.drawerlayout:drawerlayout:1.2.0")
    // Material 3, for rounded surfaces, ripples and a type scale. The stock
    // widgets are square, flat and grey, and a terminal client that looks like
    // an Eclipse dialog undersells what it does.
    implementation("com.google.android.material:material:1.12.0")
    // The daemon speaks HTTP for the session list and a WebSocket for the bytes.
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation(project(":terminal-view"))
}
