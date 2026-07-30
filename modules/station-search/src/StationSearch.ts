import { requireOptionalNativeModule } from 'expo';

export type NativeStationSearchResult = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  address: string;
  category: string;
};

type StationSearchNativeModule = {
  search(
    query: string,
    latitude?: number,
    longitude?: number,
  ): Promise<NativeStationSearchResult[]>;
};

const nativeModule = requireOptionalNativeModule<StationSearchNativeModule>('StationSearch');

export function searchStationsNative(
  query: string,
  bias?: { latitude: number; longitude: number } | null,
) {
  if (!nativeModule) {
    throw new Error('当前运行版本不含系统站点搜索，请安装最新测试版');
  }
  return nativeModule.search(query, bias?.latitude, bias?.longitude);
}
