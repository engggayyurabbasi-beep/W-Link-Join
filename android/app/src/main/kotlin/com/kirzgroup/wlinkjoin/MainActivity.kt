package com.kirzgroup.wlinkjoin

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugins.googlemobileads.GoogleMobileAdsPlugin

class MainActivity : FlutterActivity() {

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        val factory = WLinkNativeAdFactory(this)

        GoogleMobileAdsPlugin.registerNativeAdFactory(
            flutterEngine,
            "wLinkNativeAd",
            factory
        )
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        GoogleMobileAdsPlugin.unregisterNativeAdFactory(
            flutterEngine,
            "wLinkNativeAd"
        )
        super.cleanUpFlutterEngine(flutterEngine)
    }
}
