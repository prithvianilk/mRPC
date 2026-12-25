plugins {
    id("com.android.application") version "8.10.1"
    id("org.jetbrains.kotlin.android") version "2.1.21"
}

val e2eDir = providers.gradleProperty("mrpcE2eDir").orNull?.let(::file)
if (e2eDir != null) layout.buildDirectory.set(e2eDir.resolve("build"))

android {
    namespace = "com.prithvianilk.mrpc"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.prithvianilk.mrpc"
        minSdk = 27
        targetSdk = 35
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    if (e2eDir != null) {
        buildTypes.create("e2e") { initWith(buildTypes.getByName("debug")) }
        sourceSets.getByName("e2e").apply {
            manifest.srcFile(e2eDir.resolve("AndroidManifest.xml"))
            res.srcDir(e2eDir.resolve("res"))
        }
    }
}
kotlin { jvmToolchain(17) }
dependencies { implementation("com.squareup.okhttp3:okhttp:4.12.0") }
