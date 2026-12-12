import org.jetbrains.kotlin.compose.compiler.gradle.ComposeCompilerGradlePluginExtension
import java.io.File

plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.kotlin.serialization) apply false
}

val composeStabilityConfig = rootProject.layout.projectDirectory.file("compose-stability.conf")
val exportComposeMetrics = providers.gradleProperty("sokami.composeMetrics").map { it.toBoolean() }.orElse(false)
val composeMetricsBaseDir = providers.gradleProperty("sokami.composeMetricsDir")
    .orElse("F:/work/sokami/android-opt-plan/compose-metrics")

subprojects {
    plugins.withId("org.jetbrains.kotlin.plugin.compose") {
        extensions.configure<ComposeCompilerGradlePluginExtension> {
            stabilityConfigurationFiles.add(composeStabilityConfig)
            if (exportComposeMetrics.get()) {
                val outDir = File(composeMetricsBaseDir.get(), project.name)
                metricsDestination.set(outDir)
                reportsDestination.set(outDir)
            }
        }
    }
}
