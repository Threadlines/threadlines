package io.github.petitoursmanu.threadlines;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** The web UI's handle on what only the app can do (apps/web/src/native/shellPlugin.ts). */
@CapacitorPlugin(
    name = "ThreadlinesShell",
    permissions = {
        @Permission(alias = ThreadlinesShellPlugin.LOCAL_NETWORK, strings = { ThreadlinesShellPlugin.ACCESS_LOCAL_NETWORK })
    }
)
public class ThreadlinesShellPlugin extends Plugin {

    static final String LOCAL_NETWORK = "localNetwork";
    /** Android 17 (API 37): reaching the LAN or the tailnet (100.x) takes this runtime permission, WebView included. */
    static final String ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK";
    private static final int API_LOCAL_NETWORK = 37;

    private void resolveLocalNetwork(PluginCall call) {
        JSObject result = new JSObject();
        String state = Build.VERSION.SDK_INT < API_LOCAL_NETWORK
            ? "granted"
            : getPermissionState(LOCAL_NETWORK).toString();
        result.put("state", state);
        call.resolve(result);
    }

    @PluginMethod
    public void checkLocalNetwork(PluginCall call) {
        resolveLocalNetwork(call);
    }

    @PluginMethod
    public void requestLocalNetwork(PluginCall call) {
        if (Build.VERSION.SDK_INT < API_LOCAL_NETWORK || getPermissionState(LOCAL_NETWORK) == PermissionState.GRANTED) {
            resolveLocalNetwork(call);
            return;
        }
        requestPermissionForAlias(LOCAL_NETWORK, call, "localNetworkCallback");
    }

    @PermissionCallback
    private void localNetworkCallback(PluginCall call) {
        resolveLocalNetwork(call);
    }

    @PluginMethod
    public void startKeepAlive(PluginCall call) {
        String title = call.getString("title", "Threadlines Mobile");
        String text = call.getString("text", "Connected to your computers.");
        try {
            KeepAliveService.start(getContext(), title, text);
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Could not start the background connection: " + error.getMessage());
        }
    }

    @PluginMethod
    public void stopKeepAlive(PluginCall call) {
        KeepAliveService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void isIgnoringBatteryOptimizations(PluginCall call) {
        JSObject result = new JSObject();
        PowerManager power = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        result.put("value", power != null && power.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        call.resolve(result);
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        Context context = getContext();
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (RuntimeException error) {
            // Some builds (Honor, Huawei, Xiaomi) hide that prompt: open the list instead.
            Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(fallback);
        }
        call.resolve();
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Context context = getContext();
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        } else {
            intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + context.getPackageName()));
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
        call.resolve();
    }
}
