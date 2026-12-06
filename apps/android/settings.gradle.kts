pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "sokami-android"

include(":app")
include(":core")
include(":ui")
include(":remote")
include(":local-tools")
include(":local-agent")

project(":core").projectDir = file("../../plugins/android/core")
project(":ui").projectDir = file("../../plugins/android/ui")
project(":remote").projectDir = file("../../plugins/android/remote")
project(":local-tools").projectDir = file("../../plugins/android/local-tools")
project(":local-agent").projectDir = file("../../plugins/android/local-agent")
