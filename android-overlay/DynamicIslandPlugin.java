package com.zynova.studio;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "DynamicIsland")
public class DynamicIslandPlugin extends Plugin {
    private static DynamicIslandPlugin instance;

    private boolean isAppInForeground = true;
    private boolean lastEnabled = false;
    private String lastTitle = "Zynova";
    private String lastArtist = "";
    private boolean lastPlaying = false;
    private String lastSize = "Sedang";
    private String lastStyle = "senja";

    @Override
    public void load() {
        super.load();
        instance = this;
    }

    public static void emitMediaAction(String action) {
        if (instance != null) {
            JSObject data = new JSObject();
            data.put("action", action);
            instance.notifyListeners("action", data, true);
        }
    }

    private boolean hasOverlayPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return Settings.canDrawOverlays(getContext());
    }

    private void sendHideIntent() {
        Context ctx = getContext();
        if (ctx == null) return;
        try {
            Intent stopIntent = new Intent(ctx, DynamicIslandOverlayService.class);
            stopIntent.setAction(DynamicIslandOverlayService.ACTION_HIDE);
            ctx.startService(stopIntent);
        } catch (Exception ignored) { }
    }

    private void sendUpdateIntent() {
        Context ctx = getContext();
        if (ctx == null || !lastEnabled || !hasOverlayPermission() || isAppInForeground) {
            sendHideIntent();
            return;
        }
        Intent intent = new Intent(ctx, DynamicIslandOverlayService.class);
        intent.setAction(DynamicIslandOverlayService.ACTION_UPDATE);
        intent.putExtra(DynamicIslandOverlayService.EXTRA_TITLE, lastTitle);
        intent.putExtra(DynamicIslandOverlayService.EXTRA_ARTIST, lastArtist);
        intent.putExtra(DynamicIslandOverlayService.EXTRA_PLAYING, lastPlaying);
        intent.putExtra(DynamicIslandOverlayService.EXTRA_SIZE, lastSize);
        intent.putExtra(DynamicIslandOverlayService.EXTRA_STYLE, lastStyle);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent);
            } else {
                ctx.startService(intent);
            }
        } catch (Exception ignored) { }
    }

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        isAppInForeground = true;
        sendHideIntent();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        isAppInForeground = true;
        sendHideIntent();
    }

    @Override
    protected void handleOnPause() {
        isAppInForeground = false;
        if (lastEnabled && hasOverlayPermission()) {
            sendUpdateIntent();
        }
        super.handleOnPause();
    }

    @Override
    protected void handleOnStop() {
        isAppInForeground = false;
        if (lastEnabled && hasOverlayPermission()) {
            sendUpdateIntent();
        }
        super.handleOnStop();
    }

    @Override
    protected void handleOnDestroy() {
        sendHideIntent();
        if (instance == this) {
            instance = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void canDrawOverlays(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", hasOverlayPermission());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestOverlayPermission(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            Intent intent = new Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + ctx.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
        }
        JSObject ret = new JSObject();
        ret.put("granted", hasOverlayPermission());
        call.resolve(ret);
    }

    @PluginMethod
    public void updateState(PluginCall call) {
        lastEnabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        lastTitle = call.getString("title", "Zynova");
        lastArtist = call.getString("artist", "");
        lastPlaying = Boolean.TRUE.equals(call.getBoolean("isPlaying", false));
        lastSize = call.getString("size", "Sedang");
        lastStyle = call.getString("style", "senja");

        if (!lastEnabled || !hasOverlayPermission()) {
            sendHideIntent();
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("reason", !lastEnabled ? "disabled" : "permission_required");
            call.resolve(ret);
            return;
        }

        // Never show Dynamic Island overlay while user is still inside the app
        if (isAppInForeground) {
            sendHideIntent();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("deferred", true);
            ret.put("reason", "app_in_foreground");
            call.resolve(ret);
            return;
        }

        sendUpdateIntent();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void hide(PluginCall call) {
        sendHideIntent();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
