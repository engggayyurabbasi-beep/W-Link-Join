package com.kirzgroup.wlinkjoin;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.google.android.gms.ads.nativead.MediaView;
import com.google.android.gms.ads.nativead.NativeAd;
import com.google.android.gms.ads.nativead.NativeAdView;

import io.flutter.plugins.googlemobileads.NativeAdFactory;
import java.util.Map;

public class WLinkNativeAdFactory implements NativeAdFactory {
    private final Context context;

    public WLinkNativeAdFactory(Context context) {
        this.context = context;
    }

    private int dp(float value) {
        return (int) (value * context.getResources()
                .getDisplayMetrics().density + 0.5f);
    }

    @Override
    public NativeAdView createNativeAd(
            NativeAd nativeAd,
            Map<String, Object> customOptions) {

        NativeAdView adView = new NativeAdView(context);

        LinearLayout container = new LinearLayout(context);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(12), dp(12), dp(12), dp(12));
        container.setBackgroundColor(Color.WHITE);

        TextView sponsored = new TextView(context);
        sponsored.setText("Ad · Sponsored");
        sponsored.setTextColor(Color.rgb(70, 100, 80));
        sponsored.setTextSize(11);
        container.addView(sponsored);

        TextView headline = new TextView(context);
        headline.setTextColor(Color.rgb(30, 40, 34));
        headline.setTextSize(16);
        headline.setTypeface(null, Typeface.BOLD);
        headline.setPadding(0, dp(6), 0, dp(6));
        headline.setText(nativeAd.getHeadline());
        container.addView(headline);

        adView.setHeadlineView(headline);

        if (nativeAd.getBody() != null) {
            TextView body = new TextView(context);
            body.setText(nativeAd.getBody());
            body.setTextColor(Color.DKGRAY);
            body.setTextSize(13);
            body.setPadding(0, 0, 0, dp(8));
            container.addView(body);
            adView.setBodyView(body);
        }

        if (nativeAd.getMediaContent() != null) {
            MediaView mediaView = new MediaView(context);
            mediaView.setLayoutParams(new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(170)));
            container.addView(mediaView);
            adView.setMediaView(mediaView);
            mediaView.setMediaContent(nativeAd.getMediaContent());
        }

        if (nativeAd.getCallToAction() != null) {
            Button action = new Button(context);
            action.setText(nativeAd.getCallToAction());
            action.setTextColor(Color.WHITE);
            action.setBackgroundTintList(
                    android.content.res.ColorStateList.valueOf(
                            Color.rgb(25, 130, 75)));
            container.addView(action);
            adView.setCallToActionView(action);
        }

        adView.addView(container);
        adView.setNativeAd(nativeAd);

        return adView;
    }
}
