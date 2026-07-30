import ExpoModulesCore
import MapKit

struct StationSearchResultRecord: Record {
  @Field var id: String = ""
  @Field var name: String = ""
  @Field var latitude: Double = 0
  @Field var longitude: Double = 0
  @Field var address: String = ""
  @Field var category: String = ""
}

public class StationSearchModule: Module {
  public func definition() -> ModuleDefinition {
    Name("StationSearch")

    // 使用系统 MapKit 搜索，不需要用户申请或输入第三方地图 Key。
    AsyncFunction("search") {
      (query: String, latitude: Double?, longitude: Double?) async throws -> [StationSearchResultRecord] in
      let request = MKLocalSearch.Request()
      request.naturalLanguageQuery = query
      request.resultTypes = [.pointOfInterest, .address]

      if let latitude, let longitude {
        request.region = MKCoordinateRegion(
          center: CLLocationCoordinate2D(latitude: latitude, longitude: longitude),
          latitudinalMeters: 120_000,
          longitudinalMeters: 120_000
        )
      }

      let response = try await MKLocalSearch(request: request).start()
      return response.mapItems.prefix(20).enumerated().map { index, item in
        let coordinate = item.placemark.coordinate
        var result = StationSearchResultRecord()
        result.id = "mapkit:\(coordinate.latitude):\(coordinate.longitude):\(index)"
        result.name = item.name ?? query
        result.latitude = coordinate.latitude
        result.longitude = coordinate.longitude
        result.address = item.placemark.title ?? ""
        result.category = item.pointOfInterestCategory?.rawValue ?? ""
        return result
      }
    }
  }
}
