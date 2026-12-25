# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# --- Threadlines Mobile ---
# The app's own plugin and WebView are reached by name (Capacitor's bridge, the layout XML).
-keep class io.github.petitoursmanu.threadlines.** { *; }
# The QR scanner plugin and Google's code scanner use reflection; R8 otherwise
# strips what they look up and scan() fails with a NullPointerException.
-keep class io.capawesome.capacitorjs.plugins.mlkit.barcodescanning.** { *; }
-keep class com.google.mlkit.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode.** { *; }
-keep class com.google.android.gms.internal.mlkit_code_scanner.** { *; }
-keep class com.google.android.gms.common.internal.ReflectedParcelable
-keep class * implements com.google.android.gms.common.internal.ReflectedParcelable { *; }
