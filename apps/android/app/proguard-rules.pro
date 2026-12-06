# Keep kotlinx.serialization generated serializers in :local-agent and :core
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
