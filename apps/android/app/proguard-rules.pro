# Keep kotlinx.serialization generated serializers and Navigation 3 NavKey routes
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.mashiro.sokami.**$$serializer { *; }
-keepclassmembers class com.mashiro.sokami.** {
    *** Companion;
}
-keepclasseswithmembers class com.mashiro.sokami.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep class com.mashiro.sokami.ui.navigation.SokamiRoute { *; }
-keep class com.mashiro.sokami.ui.navigation.SokamiRoute$* { *; }

# Keep Shizuku UserService (loaded by class name in uid=2000 process) and AIDL Binder stubs
-keep class com.mashiro.sokami.localtools.SokamiShellUserService { *; }
-keep class com.mashiro.sokami.localtools.ISokamiShellService { *; }
-keep class com.mashiro.sokami.localtools.ISokamiShellService$** { *; }
-keep class com.mashiro.sokami.localtools.ShellContext { *; }

# Strip verbose/debug log calls in Release builds while preserving Log.i/w/e diagnostics
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}
