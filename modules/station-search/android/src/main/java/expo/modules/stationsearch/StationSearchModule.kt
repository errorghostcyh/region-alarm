package expo.modules.stationsearch

import android.location.Geocoder
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

class StationSearchModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("StationSearch")

    // Android 先使用系统 Geocoder；正式国内版仍可在 JS 层优先使用已配置的高德服务。
    AsyncFunction("search") { query: String, latitude: Double?, longitude: Double? ->
      val context = appContext.reactContext
        ?: return@AsyncFunction emptyList<Map<String, Any?>>()
      val geocoder = Geocoder(context, Locale.getDefault())
      @Suppress("DEPRECATION")
      val addresses = geocoder.getFromLocationName(query, 20) ?: emptyList()
      addresses.mapIndexed { index, address ->
        mapOf(
          "id" to "geocoder:${address.latitude}:${address.longitude}:$index",
          "name" to (address.featureName ?: query),
          "latitude" to address.latitude,
          "longitude" to address.longitude,
          "address" to (address.getAddressLine(0) ?: ""),
          "category" to ""
        )
      }
    }
  }
}
