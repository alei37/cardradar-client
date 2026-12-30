package cc.cardradar.mobile

import android.os.Bundle
import com.getcapacitor.BridgeActivity

/**
 * CardRadar 卡带雷达的宿主 Activity。
 *
 * 两个本地插件必须显式注册（不依赖 `capacitor.plugins.json` 的自动装载）：
 * `PddWebViewBridge` 负责内置领券浏览器，`PriceWatchBridge` 负责 WorkManager 降价提醒。
 *
 * 注意注册顺序：`BridgeActivity.onCreate` 里会立刻创建 Bridge 并装载插件，
 * 因此 registerPlugin 必须放在 `super.onCreate(savedInstanceState)` 之前。
 */
class MainActivity : BridgeActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(PddWebViewPlugin::class.java)
        registerPlugin(PriceWatchPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
