plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val fieldBaseUrl = (project.findProperty("fieldBaseUrl") as String?) ?: "http://localhost:3001"
val demoMode = (project.findProperty("demoMode") as String?) == "true"

android {
    namespace = "com.desiteatime.fieldassist"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.desiteatime.fieldassist"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"
        buildConfigField("String", "BASE_URL", "\"$fieldBaseUrl\"")
        buildConfigField("boolean", "DEMO", "$demoMode")
    }

    signingConfigs {
        val ks = System.getenv("ANDROID_KEYSTORE_FILE")
        if (ks != null) {
            create("release") {
                storeFile = file(ks)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.5.0")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
