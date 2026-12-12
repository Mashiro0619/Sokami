import org.gradle.api.GradleException
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.mashiro.sokami"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "com.mashiro.sokami"
        minSdk = 34
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    androidResources {
        localeFilters += listOf("en", "zh-rCN")
    }

    val localProps = Properties().apply {
        val f = rootProject.file("local.properties")
        if (f.isFile) f.inputStream().use(::load)
    }
    fun signingValue(envKey: String, propKey: String): String? =
        System.getenv(envKey)?.takeIf { it.isNotBlank() }
            ?: localProps.getProperty(propKey)?.takeIf { it.isNotBlank() }

    val releaseStorePath = signingValue("ANDROID_KEYSTORE_PATH", "sokami.release.storeFile")
    val releaseStorePassword = signingValue("ANDROID_KEYSTORE_PASSWORD", "sokami.release.storePassword")
    val releaseKeyAlias = signingValue("ANDROID_KEY_ALIAS", "sokami.release.keyAlias")
    val releaseKeyPassword = signingValue("ANDROID_KEY_PASSWORD", "sokami.release.keyPassword")
    val signingFields = listOf(
        "ANDROID_KEYSTORE_PATH / sokami.release.storeFile" to releaseStorePath,
        "ANDROID_KEYSTORE_PASSWORD / sokami.release.storePassword" to releaseStorePassword,
        "ANDROID_KEY_ALIAS / sokami.release.keyAlias" to releaseKeyAlias,
        "ANDROID_KEY_PASSWORD / sokami.release.keyPassword" to releaseKeyPassword,
    )
    val hasAnySigningField = signingFields.any { it.second != null }
    if (hasAnySigningField) {
        val missing = signingFields.filter { it.second == null }.map { it.first }
        if (missing.isNotEmpty()) {
            throw GradleException(
                "Incomplete Android release signing configuration; missing: ${missing.joinToString(", ")}",
            )
        }
        val keystoreFile = rootProject.file(releaseStorePath!!)
        if (!keystoreFile.isFile) {
            throw GradleException(
                "Android release keystore file not found at configured path: ${keystoreFile.path}",
            )
        }
    }

    signingConfigs {
        if (hasAnySigningField) {
            create("release") {
                storeFile = rootProject.file(releaseStorePath!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = false
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasAnySigningField) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
            excludes += "/META-INF/*.version"
            excludes += "/META-INF/androidx/**"
            excludes += "/DebugProbesKt.bin"
            excludes += "/kotlin-tooling-metadata.json"
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":ui"))
    implementation(project(":remote"))
    implementation(project(":local-tools"))
    implementation(project(":local-agent"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.viewmodel.navigation3)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.animation)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.navigation3.runtime)
    implementation(libs.androidx.navigation3.ui)
    implementation(libs.androidx.adaptive)
    implementation(libs.androidx.adaptive.layout)
    implementation(libs.androidx.adaptive.navigation3)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.compose)
    implementation(libs.zxing.core)
    implementation(libs.shizuku.api)
    implementation(libs.shizuku.provider)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)

    debugImplementation(libs.androidx.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
