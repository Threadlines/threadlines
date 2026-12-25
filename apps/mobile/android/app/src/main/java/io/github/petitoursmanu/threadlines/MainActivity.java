package io.github.petitoursmanu.threadlines;

import android.os.Build;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ThreadlinesShellPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        WebView webView = getBridge().getWebView();
        WebSettings settings = webView.getSettings();
        // The UI sizes its own type; Android's font scale on top of it breaks the layout.
        settings.setTextZoom(100);
        // The UI scrolls inside its own panes; the page-level bars only flash over the system bars.
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        // Keep the page's renderer as important as the app while it runs in the
        // background, so Android doesn't reclaim it and drop the connections.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
    }
}
