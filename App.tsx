import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  Vibration,
  View,
} from 'react-native';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isRunningInExpoGo } from 'expo';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { StatusBar } from 'expo-status-bar';
import * as TaskManager from 'expo-task-manager';
import MapView, {
  Circle,
  LatLng,
  MapPressEvent,
  Marker,
  Polyline,
  Region,
  UserLocationChangeEvent,
} from 'react-native-maps';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { searchStationsNative } from './modules/station-search/src/StationSearch';

const MIN_RADIUS_METERS = 100;
const MAX_RADIUS_METERS = 2000;
const GEOFENCE_TASK_NAME = 'region-alarm-geofence';
const BACKGROUND_LOCATION_TASK_NAME = 'region-alarm-background-location';
const GEOFENCE_IDENTIFIER = 'active-alarm-zone';
const NOTIFICATION_CHANNEL_ID = 'region-alarm';
const NOTIFICATION_CATEGORY_ID = 'region-alarm-actions';
const STOP_ALARM_ACTION_ID = 'stop-region-alarm';
const ALARM_SETTINGS_STORAGE_KEY = 'region-alarm/settings-v1';
const LAST_TRIGGER_STORAGE_KEY = 'region-alarm/last-trigger-at-v1';
const BACKGROUND_INSIDE_STORAGE_KEY = 'region-alarm/background-inside-v1';
const INSIDE_CONFIRMATION_STORAGE_KEY = 'region-alarm/inside-confirmation-v1';
const PERMISSION_DISCLOSURE_STORAGE_KEY = 'region-alarm/permission-disclosure-v1';
const ALARM_DEBOUNCE_MS = 30_000;
const AMAP_PLACE_ENDPOINT = 'https://restapi.amap.com/v5/place/polygon';
const AMAP_PLACE_TEXT_ENDPOINT = 'https://restapi.amap.com/v5/place/text';
const AMAP_STOP_ENDPOINT = 'https://restapi.amap.com/v3/bus/stopname';
const AMAP_LINE_ENDPOINT = 'https://restapi.amap.com/v3/bus/lineid';
const MAJOR_TRANSIT_CITIES = new Set([
  '北京市',
  '上海市',
  '广州市',
  '深圳市',
  '成都市',
  '重庆市',
  '西安市',
  '武汉市',
]);

type TransitLayer = 'rail' | 'subway' | 'bus';

type TransitStop = {
  id: string;
  name: string;
  coordinate: LatLng;
  layer: TransitLayer;
  address: string;
  adcode: string;
  citycode: string;
  cityname: string;
};

type TransitLineSummary = {
  id: string;
  name: string;
};

type TransitLine = TransitLineSummary & {
  color: string;
  coordinates: LatLng[];
};

type AmapPoi = {
  id?: string;
  name?: string;
  location?: string;
  address?: string | string[];
  adcode?: string;
  citycode?: string | string[];
  cityname?: string | string[];
  typecode?: string;
};

type AmapResponse<T> = {
  status?: string;
  info?: string;
  infocode?: string;
  pois?: AmapPoi[];
  busstops?: T[];
  buslines?: T[];
};

type GeofencingTaskData = {
  eventType: Location.GeofencingEventType;
  region: Location.LocationRegion;
};

type BackgroundLocationTaskData = {
  locations: Location.LocationObject[];
};

type PersistedAlarmSettings = {
  // center 始终使用 Core Location/GPS 坐标，供距离和系统地理围栏使用。
  center: LatLng | null;
  // displayCenter 保留地图组件坐标，保证 Marker/Circle 与底图视觉位置一致。
  displayCenter?: LatLng | null;
  coordinateVersion?: 2;
  mapCoordinateMode?: 'unknown' | 'native' | 'gcj02';
  centerSource?: 'map' | 'gps';
  radius: number;
  stationName: string;
};

type RegionPositionState = {
  state: 'inside' | 'outside' | 'uncertain';
  distance: number;
  accuracy: number;
};

// Haversine：用于显示设置提醒时，当前位置到中心点的直线距离。
function getDistanceMeters(from: LatLng, to: LatLng): number {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = toRadians(to.latitude - from.latitude);
  const longitudeDelta = toRadians(to.longitude - from.longitude);
  const fromLatitude = toRadians(from.latitude);
  const toLatitude = toRadians(to.latitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLatitude) *
      Math.cos(toLatitude) *
      Math.sin(longitudeDelta / 2) ** 2;

  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(haversine));
}

// 只有“当前位置 + 定位误差圆”整体进入提醒区域才算真正进入。
// 位于边界误差带时保持 uncertain，避免 GPS 漂移造成圆外误报。
function classifyRegionPosition(
  location: Location.LocationObject,
  alarmCenter: LatLng,
  radius: number,
): RegionPositionState {
  const coordinate = {
    latitude: location.coords.latitude,
    longitude: location.coords.longitude,
  };
  const distance = getDistanceMeters(coordinate, alarmCenter);
  const reportedAccuracy = location.coords.accuracy;
  const accuracy = Math.max(10, Number.isFinite(reportedAccuracy) ? Number(reportedAccuracy) : 100);

  if (distance + accuracy <= radius) return { state: 'inside', distance, accuracy };
  if (distance - accuracy > radius) return { state: 'outside', distance, accuracy };
  return { state: 'uncertain', distance, accuracy };
}

// 高德 Web 服务返回 GCJ-02；MapKit/定位使用 WGS-84，国内需要双向转换。
function isOutsideChina(latitude: number, longitude: number) {
  return longitude < 72.004 || longitude > 137.8347 || latitude < 0.8293 || latitude > 55.8271;
}

function transformLatitude(longitude: number, latitude: number) {
  let result = -100 + 2 * longitude + 3 * latitude + 0.2 * latitude ** 2;
  result += 0.1 * longitude * latitude + 0.2 * Math.sqrt(Math.abs(longitude));
  result += ((20 * Math.sin(6 * longitude * Math.PI) + 20 * Math.sin(2 * longitude * Math.PI)) * 2) / 3;
  result += ((20 * Math.sin(latitude * Math.PI) + 40 * Math.sin((latitude / 3) * Math.PI)) * 2) / 3;
  return result + ((160 * Math.sin((latitude / 12) * Math.PI) + 320 * Math.sin((latitude / 30) * Math.PI)) * 2) / 3;
}

function transformLongitude(longitude: number, latitude: number) {
  let result = 300 + longitude + 2 * latitude + 0.1 * longitude ** 2;
  result += 0.1 * longitude * latitude + 0.1 * Math.sqrt(Math.abs(longitude));
  result += ((20 * Math.sin(6 * longitude * Math.PI) + 20 * Math.sin(2 * longitude * Math.PI)) * 2) / 3;
  result += ((20 * Math.sin(longitude * Math.PI) + 40 * Math.sin((longitude / 3) * Math.PI)) * 2) / 3;
  return result + ((150 * Math.sin((longitude / 12) * Math.PI) + 300 * Math.sin((longitude / 30) * Math.PI)) * 2) / 3;
}

function wgs84ToGcj02(coordinate: LatLng): LatLng {
  if (isOutsideChina(coordinate.latitude, coordinate.longitude)) return coordinate;
  const earthRadius = 6_378_245;
  const eccentricity = 0.006693421622965943;
  const latitudeOffset = transformLatitude(coordinate.longitude - 105, coordinate.latitude - 35);
  const longitudeOffset = transformLongitude(coordinate.longitude - 105, coordinate.latitude - 35);
  const radianLatitude = (coordinate.latitude / 180) * Math.PI;
  const magic = 1 - eccentricity * Math.sin(radianLatitude) ** 2;
  const adjustedLatitude =
    coordinate.latitude +
    (latitudeOffset * 180) /
      (((earthRadius * (1 - eccentricity)) / (magic * Math.sqrt(magic))) * Math.PI);
  const adjustedLongitude =
    coordinate.longitude +
    (longitudeOffset * 180) /
      ((earthRadius / Math.sqrt(magic)) * Math.cos(radianLatitude) * Math.PI);
  return { latitude: adjustedLatitude, longitude: adjustedLongitude };
}

function gcj02ToWgs84(coordinate: LatLng): LatLng {
  const converted = wgs84ToGcj02(coordinate);
  return {
    latitude: coordinate.latitude * 2 - converted.latitude,
    longitude: coordinate.longitude * 2 - converted.longitude,
  };
}

function parseAmapCoordinate(value?: string): LatLng | null {
  if (!value) return null;
  const [longitude, latitude] = value.split(',').map(Number);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return gcj02ToWgs84({ latitude, longitude });
}

function firstText(value?: string | string[]) {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

function normalizeLineColor(value?: string) {
  if (!value) return '#2563EB';
  const color = value.startsWith('#') ? value : `#${value}`;
  return /^#[0-9a-f]{6}$/i.test(color) ? color : '#2563EB';
}

function waitFor(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function ensureAlarmChannelAsync() {
  if (process.env.EXPO_OS !== 'android') return;

  // Android 8+ 的声音和振动强度由通知频道控制。
  await Notifications.setNotificationChannelAsync(NOTIFICATION_CHANNEL_ID, {
    name: '地区闹钟',
    description: '进入提醒区域时播放声音并震动',
    importance: Notifications.AndroidImportance.MAX,
    sound: 'default',
    enableVibrate: true,
    vibrationPattern: [0, 500, 250, 500, 250, 800],
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
  });
}

async function ensureAlarmNotificationCategoryAsync() {
  await Notifications.setNotificationCategoryAsync(NOTIFICATION_CATEGORY_ID, [
    {
      identifier: STOP_ALARM_ACTION_ID,
      buttonTitle: '停止闹钟',
      options: {
        isDestructive: true,
        opensAppToForeground: true,
      },
    },
  ]);
}

async function scheduleAlarmNotificationAsync() {
  await ensureAlarmChannelAsync();
  await Notifications.scheduleNotificationAsync({
    content: {
      title: '快到了，醒一醒',
      body: '已进入提醒区域',
      data: { type: 'region-alarm' },
      sound: 'default',
      vibrate: [0, 500, 250, 500, 250, 800],
      priority: Notifications.AndroidNotificationPriority.MAX,
      categoryIdentifier: NOTIFICATION_CATEGORY_ID,
      interruptionLevel: 'active',
      sticky: process.env.EXPO_OS === 'android',
      autoDismiss: false,
    },
    trigger:
      process.env.EXPO_OS === 'android'
        ? {
            type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
            seconds: 1,
            channelId: NOTIFICATION_CHANNEL_ID,
          }
        : null,
  });
}

// 前台、地理围栏和连续后台定位共用同一个持久化防抖，避免同时回调造成重复提醒。
async function triggerAlarmNotificationIfAllowedAsync(): Promise<boolean> {
  const lastTriggerValue = await AsyncStorage.getItem(LAST_TRIGGER_STORAGE_KEY);
  const lastTriggerAt = Number(lastTriggerValue ?? 0);
  const now = Date.now();
  if (Number.isFinite(lastTriggerAt) && now - lastTriggerAt < ALARM_DEBOUNCE_MS) {
    return false;
  }
  await AsyncStorage.setItem(LAST_TRIGGER_STORAGE_KEY, String(now));
  await scheduleAlarmNotificationAsync();
  return true;
}

type BackgroundEvaluationResult = {
  position: RegionPositionState;
  didTrigger: boolean;
};

// 后台定位必须经过“精度误差圆完整进入 + 连续两次确认”才触发。
// 系统地理围栏只负责唤醒任务，不能直接当成精确的闹钟边界。
async function evaluateBackgroundLocationAsync(
  location: Location.LocationObject,
  settings: Partial<PersistedAlarmSettings>,
): Promise<BackgroundEvaluationResult | null> {
  if (!settings.center || !Number.isFinite(settings.radius)) return null;

  const position = classifyRegionPosition(location, settings.center, Number(settings.radius));
  const wasInside =
    (await AsyncStorage.getItem(BACKGROUND_INSIDE_STORAGE_KEY)) === 'true';
  const previousConfirmationCount = Number(
    (await AsyncStorage.getItem(INSIDE_CONFIRMATION_STORAGE_KEY)) ?? 0,
  );

  if (position.state === 'outside') {
    await Promise.all([
      AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'false'),
      AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0'),
    ]);
    return { position, didTrigger: false };
  }

  if (position.state === 'uncertain') {
    await AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0');
    return { position, didTrigger: false };
  }

  const confirmationCount = Math.min(previousConfirmationCount + 1, 2);
  await AsyncStorage.setItem(
    INSIDE_CONFIRMATION_STORAGE_KEY,
    String(confirmationCount),
  );
  if (wasInside || confirmationCount < 2) {
    return { position, didTrigger: false };
  }

  await AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'true');
  const didTrigger = await triggerAlarmNotificationIfAllowedAsync();
  return { position, didTrigger };
}

// 必须在 React 组件外定义，否则系统在后台唤醒 JS 时找不到任务。
if (!TaskManager.isTaskDefined(GEOFENCE_TASK_NAME)) {
  TaskManager.defineTask<GeofencingTaskData>(
    GEOFENCE_TASK_NAME,
    async ({ data, error }) => {
      if (error) {
        console.error('Geofencing task failed:', error.message);
        return;
      }

      // iOS/Android 的围栏边界都有系统缓冲区；收到 Enter 后再获取两次精确位置复核。
      if (data?.eventType === Location.GeofencingEventType.Enter) {
        try {
          const savedSettings = await AsyncStorage.getItem(ALARM_SETTINGS_STORAGE_KEY);
          if (!savedSettings) return;
          const settings = JSON.parse(savedSettings) as Partial<PersistedAlarmSettings>;
          const firstLocation = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Highest,
          });
          const firstResult = await evaluateBackgroundLocationAsync(firstLocation, settings);
          if (firstResult?.position.state !== 'inside' || firstResult.didTrigger) return;

          await waitFor(1_200);
          const secondLocation = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Highest,
          });
          await evaluateBackgroundLocationAsync(secondLocation, settings);
        } catch (verificationError) {
          console.error('Geofence verification failed:', verificationError);
        }
      }
    },
  );
}


// 地理围栏由系统节能调度，可能有延迟；连续后台定位用于更快地补充判断。
if (!TaskManager.isTaskDefined(BACKGROUND_LOCATION_TASK_NAME)) {
  TaskManager.defineTask<BackgroundLocationTaskData>(
    BACKGROUND_LOCATION_TASK_NAME,
    async ({ data, error }) => {
      if (error) {
        console.error('Background location task failed:', error.message);
        return;
      }
      const latestLocation = data?.locations?.at(-1);
      if (!latestLocation) return;

      const savedSettings = await AsyncStorage.getItem(ALARM_SETTINGS_STORAGE_KEY);
      if (!savedSettings) return;
      const settings = JSON.parse(savedSettings) as Partial<PersistedAlarmSettings>;
      if (!settings.center || !Number.isFinite(settings.radius)) return;

      await evaluateBackgroundLocationAsync(latestLocation, settings);
    },
  );
}

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

function RegionAlarmScreen() {
  const insets = useSafeAreaInsets();
  const mapRef = useRef<MapView | null>(null);
  const centerRef = useRef<LatLng | null>(null);
  const displayCenterRef = useRef<LatLng | null>(null);
  const centerSourceRef = useRef<'map' | 'gps'>('map');
  const radiusRef = useRef(500);
  const trackingEnabledRef = useRef(false);
  const currentLocationRef = useRef<LatLng | null>(null);
  const currentLocationTimestampRef = useRef(0);
  const mapUserLocationRef = useRef<LatLng | null>(null);
  const mapUserLocationTimestampRef = useRef(0);
  const mapCoordinateModeRef = useRef<'unknown' | 'native' | 'gcj02'>('unknown');
  const foregroundSubscriptionRef = useRef<Location.LocationSubscription | null>(null);
  const lastNotificationAtRef = useRef(0);
  const insideRegionRef = useRef(false);
  const trackingModeRef = useRef<'off' | 'foreground' | 'geofence'>('off');
  const currentMapRegionRef = useRef<Region>({
    latitude: 31.2304,
    longitude: 121.4737,
    latitudeDelta: 0.08,
    longitudeDelta: 0.08,
  });
  const transitFetchAbortRef = useRef<AbortController | null>(null);
  const transitLoadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTransitQueryRef = useRef<{ signature: string; stops: TransitStop[] } | null>(null);
  const stationSearchAbortRef = useRef<AbortController | null>(null);
  const stationSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextStationSearchRef = useRef(false);
  const stateHydratedRef = useRef(false);

  const [center, setCenter] = useState<LatLng | null>(null);
  const [radius, setRadius] = useState(500);
  const [distance, setDistance] = useState<number | null>(null);
  const [trackingEnabled, setTrackingEnabled] = useState(false);
  const [alarmActive, setAlarmActive] = useState(false);
  const [permissionGuideVisible, setPermissionGuideVisible] = useState(false);
  const [needsSettings, setNeedsSettings] = useState(false);
  const [savedStationName, setSavedStationName] = useState('');
  const [statusMessage, setStatusMessage] = useState('设置提醒区域后，打开监听开关');
  const initialAmapKey = process.env.EXPO_PUBLIC_AMAP_WEB_KEY?.trim() ?? '';
  const amapKey = initialAmapKey;
  const [trafficPanelOpen, setTrafficPanelOpen] = useState(false);
  const [trafficLayers, setTrafficLayers] = useState<Record<TransitLayer, boolean>>({
    rail: true,
    subway: true,
    bus: false,
  });
  const [transitStops, setTransitStops] = useState<TransitStop[]>([]);
  const [selectedTransitStop, setSelectedTransitStop] = useState<TransitStop | null>(null);
  const [availableLines, setAvailableLines] = useState<TransitLineSummary[]>([]);
  const [activeTransitLine, setActiveTransitLine] = useState<TransitLine | null>(null);
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [lineLoading, setLineLoading] = useState(false);
  const [stationQuery, setStationQuery] = useState('');
  const [stationSearchResults, setStationSearchResults] = useState<TransitStop[]>([]);
  const [stationSearchLoading, setStationSearchLoading] = useState(false);
  const [stationSearchMessage, setStationSearchMessage] = useState('');
  const [trafficStatus, setTrafficStatus] = useState(
    initialAmapKey ? '移动地图以加载当前范围交通站点' : '站点搜索可用；交通图层数据待配置',
  );

  useEffect(() => {
    async function restoreAppState() {
      try {
        await ensureAlarmNotificationCategoryAsync();
        const [savedSettings, savedLastTrigger] = await Promise.all([
          AsyncStorage.getItem(ALARM_SETTINGS_STORAGE_KEY),
          AsyncStorage.getItem(LAST_TRIGGER_STORAGE_KEY),
        ]);
        if (savedLastTrigger) {
          lastNotificationAtRef.current = Number(savedLastTrigger) || 0;
        }

        if (savedSettings) {
          const parsed = JSON.parse(savedSettings) as Partial<PersistedAlarmSettings>;
          const savedCenter = parsed.center;
          const savedDisplayCenter = parsed.displayCenter ?? savedCenter;
          const savedRadius = Math.min(
            MAX_RADIUS_METERS,
            Math.max(MIN_RADIUS_METERS, Number(parsed.radius) || 500),
          );
          if (
            savedCenter &&
            Number.isFinite(savedCenter.latitude) &&
            Number.isFinite(savedCenter.longitude)
          ) {
            const restoredDisplayCenter = savedDisplayCenter ?? savedCenter;
            centerRef.current = savedCenter;
            displayCenterRef.current = restoredDisplayCenter;
            centerSourceRef.current = parsed.centerSource ?? 'map';
            mapCoordinateModeRef.current = parsed.mapCoordinateMode ?? 'unknown';
            radiusRef.current = savedRadius;
            setCenter(restoredDisplayCenter);
            setRadius(savedRadius);
            setSavedStationName(parsed.stationName ?? '');
            if (parsed.stationName) {
              suppressNextStationSearchRef.current = true;
              setStationQuery(parsed.stationName);
            }
            mapRef.current?.animateToRegion(
              {
                ...restoredDisplayCenter,
                latitudeDelta: 0.03,
                longitudeDelta: 0.03,
              },
              450,
            );
          }
        }

        if (isRunningInExpoGo()) return;
        const [isGeofenceRegistered, isBackgroundLocationRunning] = await Promise.all([
          Location.hasStartedGeofencingAsync(GEOFENCE_TASK_NAME),
          Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME),
        ]);
        const isRegistered = isGeofenceRegistered || isBackgroundLocationRunning;
        if (isRegistered && !centerRef.current) {
          if (isGeofenceRegistered) await Location.stopGeofencingAsync(GEOFENCE_TASK_NAME);
          if (isBackgroundLocationRunning) {
            await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME);
          }
          trackingEnabledRef.current = false;
          trackingModeRef.current = 'off';
          setTrackingEnabled(false);
          setStatusMessage('版本升级完成，请重新选择提醒地点并开启监听');
          return;
        }
        trackingEnabledRef.current = isRegistered;
        trackingModeRef.current = isRegistered ? 'geofence' : 'off';
        setTrackingEnabled(isRegistered);
        if (isRegistered) {
          await refreshCurrentLocationAsync(false);
          if (!isGeofenceRegistered || !isBackgroundLocationRunning) {
            await registerGeofenceAsync(centerRef.current, radiusRef.current);
          }
          setStatusMessage('已恢复后台双重监听，提醒区域正在监测');
        } else if (centerRef.current) {
          setStatusMessage('已恢复上次目的地，打开监听后生效');
        }
      } catch (error) {
        setStatusMessage(error instanceof Error ? `恢复设置失败：${error.message}` : '恢复设置失败');
      } finally {
        stateHydratedRef.current = true;
      }
    }

    void restoreAppState();

    return () => {
      foregroundSubscriptionRef.current?.remove();
      foregroundSubscriptionRef.current = null;
    };
  }, []);

  useEffect(() => {
    scheduleTransitLoad(currentMapRegionRef.current);
    return () => {
      if (transitLoadTimerRef.current) clearTimeout(transitLoadTimerRef.current);
      transitFetchAbortRef.current?.abort();
    };
  }, [amapKey, trafficLayers.rail, trafficLayers.subway, trafficLayers.bus]);

  useEffect(() => {
    if (stationSearchTimerRef.current) clearTimeout(stationSearchTimerRef.current);
    stationSearchAbortRef.current?.abort();
    const query = stationQuery.trim();
    if (suppressNextStationSearchRef.current) {
      suppressNextStationSearchRef.current = false;
      setStationSearchLoading(false);
      return;
    }
    if (!query) {
      setStationSearchResults([]);
      setStationSearchMessage('');
      setStationSearchLoading(false);
      return;
    }
    stationSearchTimerRef.current = setTimeout(() => {
      void searchStationsAsync(query);
    }, 350);
    return () => {
      if (stationSearchTimerRef.current) clearTimeout(stationSearchTimerRef.current);
      stationSearchAbortRef.current?.abort();
    };
  }, [stationQuery, amapKey]);

  useEffect(() => {
    // repeat=true 会一直循环，直到用户点击按钮后调用 Vibration.cancel()。
    if (alarmActive) {
      Vibration.cancel();
      Vibration.vibrate([0, 500, 300, 500, 300, 800], true);
    } else {
      Vibration.cancel();
    }

    return () => Vibration.cancel();
  }, [alarmActive]);

  useEffect(() => {
    const lastResponse = Notifications.getLastNotificationResponse();
    if (lastResponse?.notification.request.content.data?.type === 'region-alarm') {
      if (lastResponse.actionIdentifier === STOP_ALARM_ACTION_ID) {
        stopAlarm();
      } else {
        setAlarmActive(true);
      }
      Notifications.clearLastNotificationResponse();
    }

    const receivedSubscription = Notifications.addNotificationReceivedListener(
      (notification) => {
        if (notification.request.content.data?.type === 'region-alarm') {
          setAlarmActive(true);
        }
      },
    );
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(
      (response) => {
        if (response.notification.request.content.data?.type === 'region-alarm') {
          if (response.actionIdentifier === STOP_ALARM_ACTION_ID) {
            stopAlarm();
          } else {
            setAlarmActive(true);
          }
        }
      },
    );

    return () => {
      receivedSubscription.remove();
      responseSubscription.remove();
    };
  }, []);

  function showSettingsRecovery(message: string) {
    setNeedsSettings(true);
    setStatusMessage(message);
    Alert.alert('需要系统权限', message, [
      { text: '稍后', style: 'cancel' },
      { text: '打开设置', onPress: () => void Linking.openSettings() },
    ]);
  }

  async function prepareForegroundPermissionsAsync(): Promise<boolean> {
    setNeedsSettings(false);
    await ensureAlarmChannelAsync();
    const notificationPermission = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowSound: true, allowBadge: false },
    });
    if (!notificationPermission.granted) {
      showSettingsRecovery('请在系统设置中允许通知、声音，地区闹钟才能提醒你。');
      return false;
    }

    const foregroundPermission = await Location.requestForegroundPermissionsAsync();
    if (foregroundPermission.status !== Location.PermissionStatus.GRANTED) {
      showSettingsRecovery('请在系统设置中先允许“使用 App 时”定位权限。');
      return false;
    }

    return true;
  }

  async function prepareBackgroundPermissionsAsync(): Promise<boolean> {
    const foregroundReady = await prepareForegroundPermissionsAsync();
    if (!foregroundReady) return false;

    const backgroundPermission = await Location.requestBackgroundPermissionsAsync();
    if (backgroundPermission.status !== Location.PermissionStatus.GRANTED) {
      showSettingsRecovery('请在系统设置中把地区闹钟的定位权限改为“始终”。');
      return false;
    }

    return true;
  }

  function alarmCoordinateFromMap(mapCoordinate: LatLng): LatLng {
    return mapCoordinateModeRef.current === 'gcj02'
      ? gcj02ToWgs84(mapCoordinate)
      : mapCoordinate;
  }

  async function refreshDistanceToCenterAsync(nextCenter = centerRef.current) {
    if (!nextCenter) return;
    const location = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Highest,
      mayShowUserSettingsDialog: true,
    });
    const nextLocation = {
      latitude: location.coords.latitude,
      longitude: location.coords.longitude,
    };
    currentLocationRef.current = nextLocation;
    currentLocationTimestampRef.current = location.timestamp || Date.now();
    setDistance(getDistanceMeters(nextLocation, nextCenter));
    if (
      mapUserLocationRef.current &&
      Date.now() - mapUserLocationTimestampRef.current <= 15_000
    ) {
      tryCalibrateMapCoordinates(mapUserLocationRef.current);
    }
  }

  function tryCalibrateMapCoordinates(mapCoordinate: LatLng) {
    const gpsCoordinate = currentLocationRef.current;
    if (!gpsCoordinate) return;
    if (Date.now() - currentLocationTimestampRef.current > 15_000) return;

    const nativeDistance = getDistanceMeters(mapCoordinate, gpsCoordinate);
    const convertedDistance = getDistanceMeters(gcj02ToWgs84(mapCoordinate), gpsCoordinate);
    let detectedMode: 'native' | 'gcj02' | null = null;
    if (nativeDistance <= 100) detectedMode = 'native';
    else if (convertedDistance <= 120 && convertedDistance + 100 < nativeDistance) {
      detectedMode = 'gcj02';
    }
    if (!detectedMode || detectedMode === mapCoordinateModeRef.current) return;

    mapCoordinateModeRef.current = detectedMode;
    const nextDisplayCenter = displayCenterRef.current;
    if (!nextDisplayCenter || centerSourceRef.current !== 'map') return;

    const correctedAlarmCenter = alarmCoordinateFromMap(nextDisplayCenter);
    centerRef.current = correctedAlarmCenter;
    insideRegionRef.current = false;
    void Promise.all([
      AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'false'),
      AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0'),
    ]);
    persistAlarmSettings(
      correctedAlarmCenter,
      nextDisplayCenter,
      radiusRef.current,
      savedStationName,
    );
    setDistance(getDistanceMeters(gpsCoordinate, correctedAlarmCenter));
    setStatusMessage(
      detectedMode === 'gcj02'
        ? '已自动校准国内地图坐标，提醒中心已对齐'
        : '地图坐标已校准，提醒中心已对齐',
    );

    if (trackingModeRef.current === 'geofence') {
      void registerGeofenceAsync(correctedAlarmCenter, radiusRef.current)
        .then(() => evaluateCurrentPositionNowAsync(correctedAlarmCenter, radiusRef.current))
        .catch((error) => {
          setStatusMessage(
            error instanceof Error ? `坐标校准失败：${error.message}` : '坐标校准失败',
          );
        });
    }
  }

  function handleMapUserLocationChange(event: UserLocationChangeEvent) {
    const coordinate = event.nativeEvent.coordinate;
    if (!coordinate) return;
    const mapCoordinate = {
      latitude: coordinate.latitude,
      longitude: coordinate.longitude,
    };
    mapUserLocationRef.current = mapCoordinate;
    mapUserLocationTimestampRef.current = Date.now();
    tryCalibrateMapCoordinates(mapCoordinate);
  }

  async function startExpoGoForegroundTrackingAsync() {
    const permissionsReady = await prepareForegroundPermissionsAsync();
    if (!permissionsReady) return;

    await refreshCurrentLocationAsync();
    foregroundSubscriptionRef.current?.remove();
    foregroundSubscriptionRef.current = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.High,
        distanceInterval: 5,
        timeInterval: 2_000,
      },
      (location) => {
        const nextLocation: LatLng = {
          latitude: location.coords.latitude,
          longitude: location.coords.longitude,
        };
        currentLocationRef.current = nextLocation;
        currentLocationTimestampRef.current = location.timestamp || Date.now();

        if (!centerRef.current) return;
        const position = classifyRegionPosition(location, centerRef.current, radiusRef.current);
        setDistance(position.distance);

        const isInside = position.state === 'inside';
        if (isInside) {
          setStatusMessage('已进入提醒区域（Expo Go 前台模式）');
          const now = Date.now();
          if (
            !insideRegionRef.current &&
            now - lastNotificationAtRef.current >= ALARM_DEBOUNCE_MS
          ) {
            lastNotificationAtRef.current = now;
            void AsyncStorage.setItem(LAST_TRIGGER_STORAGE_KEY, String(now));
            setAlarmActive(true);
            void scheduleAlarmNotificationAsync();
          }
        } else if (position.state === 'uncertain') {
          setStatusMessage(`定位误差约 ±${Math.round(position.accuracy)} 米，正在确认边界`);
        } else {
          setStatusMessage('Expo Go 前台监听中；锁屏后台需开发构建');
        }
        insideRegionRef.current = isInside;
      },
    );

    trackingEnabledRef.current = true;
    trackingModeRef.current = 'foreground';
    setTrackingEnabled(true);
    setStatusMessage(
      centerRef.current
        ? 'Expo Go 前台监听中；锁屏后台需开发构建'
        : '前台监听已开启，请点击地图设置提醒中心',
    );
  }

  async function refreshCurrentLocationAsync(animateMap = true) {
    const location = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Highest,
    });
    const nextLocation: LatLng = {
      latitude: location.coords.latitude,
      longitude: location.coords.longitude,
    };
    currentLocationRef.current = nextLocation;
    currentLocationTimestampRef.current = location.timestamp || Date.now();
    if (centerRef.current) setDistance(getDistanceMeters(nextLocation, centerRef.current));
    if (animateMap) {
      mapRef.current?.animateToRegion(
        {
          ...nextLocation,
          latitudeDelta: 0.03,
          longitudeDelta: 0.03,
        },
        500,
      );
    }
  }

  async function registerGeofenceAsync(
    nextCenter = centerRef.current,
    nextRadius = radiusRef.current,
  ) {
    if (!nextCenter) {
      setStatusMessage('监听已开启，请点击地图设置提醒中心');
      return;
    }

    await Location.startGeofencingAsync(GEOFENCE_TASK_NAME, [
      {
        identifier: GEOFENCE_IDENTIFIER,
        latitude: nextCenter.latitude,
        longitude: nextCenter.longitude,
        radius: nextRadius,
        notifyOnEnter: true,
        notifyOnExit: false,
      },
    ]);

    const backgroundUpdatesRunning = await Location.hasStartedLocationUpdatesAsync(
      BACKGROUND_LOCATION_TASK_NAME,
    );
    if (!backgroundUpdatesRunning) {
      await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME, {
        accuracy: Location.Accuracy.Highest,
        distanceInterval: 5,
        deferredUpdatesDistance: 5,
        deferredUpdatesInterval: 2_000,
        activityType: Location.ActivityType.OtherNavigation,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: '地区闹钟正在监听',
          notificationBody: '接近提醒区域时会通知你',
          notificationColor: '#EA580C',
        },
      });
    }
    setStatusMessage('后台双重监听正在运行');
  }

  async function evaluateCurrentPositionNowAsync(
    nextCenter = centerRef.current,
    nextRadius = radiusRef.current,
  ) {
    if (!nextCenter || !trackingEnabledRef.current) return;
    const location = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Highest,
      mayShowUserSettingsDialog: true,
    });
    const currentCoordinate: LatLng = {
      latitude: location.coords.latitude,
      longitude: location.coords.longitude,
    };
    currentLocationRef.current = currentCoordinate;
    currentLocationTimestampRef.current = location.timestamp || Date.now();
    const firstResult = await evaluateBackgroundLocationAsync(location, {
      center: nextCenter,
      radius: nextRadius,
    });
    if (!firstResult) return;
    setDistance(firstResult.position.distance);
    insideRegionRef.current = firstResult.position.state === 'inside';

    if (firstResult.position.state === 'inside') {
      let didTrigger = firstResult.didTrigger;
      if (!didTrigger) {
        await waitFor(1_000);
        const confirmationLocation = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Highest,
          mayShowUserSettingsDialog: true,
        });
        const confirmationResult = await evaluateBackgroundLocationAsync(
          confirmationLocation,
          { center: nextCenter, radius: nextRadius },
        );
        didTrigger = confirmationResult?.didTrigger ?? false;
        if (confirmationResult) {
          const confirmedCoordinate = {
            latitude: confirmationLocation.coords.latitude,
            longitude: confirmationLocation.coords.longitude,
          };
          currentLocationRef.current = confirmedCoordinate;
          currentLocationTimestampRef.current = confirmationLocation.timestamp || Date.now();
          setDistance(confirmationResult.position.distance);
        }
      }
      if (didTrigger) {
        lastNotificationAtRef.current = Date.now();
        setAlarmActive(true);
      }
      setStatusMessage(didTrigger ? '已进入提醒区域，闹钟已触发' : '已在提醒区域内');
    } else if (firstResult.position.state === 'uncertain') {
      setStatusMessage(
        `距中心约 ${Math.round(firstResult.position.distance)} 米，定位误差 ±${Math.round(firstResult.position.accuracy)} 米，暂不触发`,
      );
    } else {
      setStatusMessage(
        `后台双重监听中，距离提醒中心约 ${Math.round(firstResult.position.distance)} 米`,
      );
    }
  }

  function scheduleTransitLoad(region: Region) {
    currentMapRegionRef.current = region;
    if (transitLoadTimerRef.current) clearTimeout(transitLoadTimerRef.current);
    transitLoadTimerRef.current = setTimeout(() => {
      void loadTransitStopsAsync(region);
    }, 1_200);
  }

  async function fetchAmapJsonAsync<T>(url: string, signal: AbortSignal) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal.aborted) {
        const abortError = new Error('请求已取消');
        abortError.name = 'AbortError';
        throw abortError;
      }
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`高德接口返回 HTTP ${response.status}`);
      const payload = (await response.json()) as AmapResponse<T>;
      if (payload.status === '1') return payload;

      const isQpsLimited =
        ['10014', '10019', '10020', '10021', '10022', '10023'].includes(
          payload.infocode ?? '',
        ) || (payload.info ?? '').includes('QPS');
      if (isQpsLimited && attempt < 2) {
        setTrafficStatus(`请求较多，${attempt + 1} 秒后自动重试…`);
        await waitFor(1_000 * 2 ** attempt);
        continue;
      }
      throw new Error(payload.info || '高德接口请求失败');
    }
    throw new Error('高德接口重试失败');
  }

  async function searchStationsAsync(queryText: string) {
    stationSearchAbortRef.current?.abort();
    const controller = new AbortController();
    stationSearchAbortRef.current = controller;
    setStationSearchLoading(true);
    setStationSearchMessage('正在搜索交通站点…');
    try {
      if (!amapKey) {
        const bias = currentLocationRef.current ?? {
          latitude: currentMapRegionRef.current.latitude,
          longitude: currentMapRegionRef.current.longitude,
        };
        const nativeResults = await searchStationsNative(queryText, bias);
        if (controller.signal.aborted) return;
        const results: TransitStop[] = nativeResults.map((result) => {
          const searchText = `${result.name} ${result.category}`.toLowerCase();
          const layer: TransitLayer =
            searchText.includes('公交') || searchText.includes('bus')
              ? 'bus'
              : searchText.includes('地铁') ||
                  searchText.includes('metro') ||
                  searchText.includes('subway')
                ? 'subway'
                : 'rail';
          return {
            id: result.id,
            name: result.name,
            coordinate: { latitude: result.latitude, longitude: result.longitude },
            layer,
            address: result.address,
            adcode: '',
            citycode: '',
            cityname: '',
          };
        });
        setStationSearchResults(results);
        setStationSearchMessage(results.length ? '' : '没有找到匹配的站点，请换一个完整站名');
        return;
      }
      const query = new URLSearchParams({
        key: amapKey,
        keywords: queryText,
        types: '150200|150500|150700',
        page_size: '20',
        page_num: '1',
      });
      const payload = await fetchAmapJsonAsync<AmapPoi>(
        `${AMAP_PLACE_TEXT_ENDPOINT}?${query}`,
        controller.signal,
      );
      const results = (payload.pois ?? []).flatMap((poi): TransitStop[] => {
        const coordinate = parseAmapCoordinate(poi.location);
        if (!coordinate || !poi.id || !poi.name) return [];
        const layer: TransitLayer = poi.typecode?.startsWith('1502')
          ? 'rail'
          : poi.typecode?.startsWith('1505')
            ? 'subway'
            : 'bus';
        return [
          {
            id: poi.id,
            name: poi.name,
            coordinate,
            layer,
            address: firstText(poi.address),
            adcode: poi.adcode ?? '',
            citycode: firstText(poi.citycode),
            cityname: firstText(poi.cityname),
          },
        ];
      });
      setStationSearchResults(results);
      setStationSearchMessage(results.length ? '' : '没有找到匹配的高铁、地铁或公交站');
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      setStationSearchResults([]);
      setStationSearchMessage(error instanceof Error ? error.message : '站点搜索失败');
    } finally {
      if (stationSearchAbortRef.current === controller) setStationSearchLoading(false);
    }
  }

  async function fetchTransitLayerAsync(
    layer: TransitLayer,
    region: Region,
    signal: AbortSignal,
  ): Promise<TransitStop[]> {
    const zoomLimit = layer === 'rail' ? 5 : layer === 'subway' ? 0.8 : 0.25;
    if (region.latitudeDelta > zoomLimit || region.longitudeDelta > zoomLimit) return [];

    const northWestGcj = wgs84ToGcj02({
      latitude: region.latitude + region.latitudeDelta / 2,
      longitude: region.longitude - region.longitudeDelta / 2,
    });
    const southEastGcj = wgs84ToGcj02({
      latitude: region.latitude - region.latitudeDelta / 2,
      longitude: region.longitude + region.longitudeDelta / 2,
    });
    const types = layer === 'rail' ? '150200' : layer === 'subway' ? '150500' : '150700';
    const polygon = `${northWestGcj.longitude.toFixed(6)},${northWestGcj.latitude.toFixed(6)}|${southEastGcj.longitude.toFixed(6)},${southEastGcj.latitude.toFixed(6)}`;
    const results: TransitStop[] = [];

    // 每层最多加载 75 个当前视野站点，继续放大后会自动获得更完整的分页结果。
    for (let page = 1; page <= 3; page += 1) {
      const query = new URLSearchParams({
        key: amapKey,
        polygon,
        types,
        page_size: '25',
        page_num: String(page),
      });
      const payload = await fetchAmapJsonAsync<AmapPoi>(`${AMAP_PLACE_ENDPOINT}?${query}`, signal);
      const pois = payload.pois ?? [];

      for (const poi of pois) {
        const coordinate = parseAmapCoordinate(poi.location);
        const cityname = firstText(poi.cityname);
        if (!coordinate || !poi.id || !poi.name) continue;
        if (layer !== 'rail' && !MAJOR_TRANSIT_CITIES.has(cityname)) continue;
        results.push({
          id: poi.id,
          name: poi.name,
          coordinate,
          layer,
          address: firstText(poi.address),
          adcode: poi.adcode ?? '',
          citycode: firstText(poi.citycode),
          cityname,
        });
      }
      if (pois.length < 25) break;
      await waitFor(450);
    }

    return results;
  }

  async function loadTransitStopsAsync(region: Region) {
    if (!amapKey) {
      setTransitStops([]);
      setTrafficStatus('交通搜索服务尚未配置');
      return;
    }

    const enabledLayers = (Object.keys(trafficLayers) as TransitLayer[]).filter(
      (layer) => trafficLayers[layer],
    );
    if (enabledLayers.length === 0) {
      setTransitStops([]);
      setTrafficStatus('交通图层已全部关闭');
      return;
    }

    const querySignature = [
      amapKey,
      enabledLayers.join(','),
      region.latitude.toFixed(3),
      region.longitude.toFixed(3),
      region.latitudeDelta.toFixed(2),
      region.longitudeDelta.toFixed(2),
    ].join(':');
    if (lastTransitQueryRef.current?.signature === querySignature) {
      setTransitStops(lastTransitQueryRef.current.stops);
      setTrafficStatus(`已使用缓存显示 ${lastTransitQueryRef.current.stops.length} 个站点`);
      return;
    }

    transitFetchAbortRef.current?.abort();
    const controller = new AbortController();
    transitFetchAbortRef.current = controller;
    setTrafficLoading(true);
    setTrafficStatus('正在加载当前范围的交通站点…');
    try {
      // 免费账户常见限制为每秒少量请求，图层必须串行，不能 Promise.all 并发打满 QPS。
      const layerResults: TransitStop[][] = [];
      for (const layer of enabledLayers) {
        layerResults.push(await fetchTransitLayerAsync(layer, region, controller.signal));
        await waitFor(450);
      }
      const deduplicated = new Map<string, TransitStop>();
      layerResults.flat().forEach((stop) => deduplicated.set(`${stop.layer}:${stop.id}`, stop));
      const nextStops = Array.from(deduplicated.values());
      setTransitStops(nextStops);
      lastTransitQueryRef.current = { signature: querySignature, stops: nextStops };
      const needsZoom =
        (trafficLayers.bus && region.latitudeDelta > 0.25) ||
        (trafficLayers.subway && region.latitudeDelta > 0.8) ||
        (trafficLayers.rail && region.latitudeDelta > 5);
      setTrafficStatus(
        needsZoom && nextStops.length === 0
          ? '请放大地图后加载站点'
          : `当前范围已显示 ${nextStops.length} 个站点`,
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      setTrafficStatus(error instanceof Error ? error.message : '交通数据加载失败');
    } finally {
      if (transitFetchAbortRef.current === controller) setTrafficLoading(false);
    }
  }

  function toggleTrafficLayer(layer: TransitLayer, enabled: boolean) {
    setTrafficLayers((current) => ({ ...current, [layer]: enabled }));
    if (!enabled) {
      setTransitStops((current) => current.filter((stop) => stop.layer !== layer));
      if (selectedTransitStop?.layer === layer) {
        setSelectedTransitStop(null);
        setAvailableLines([]);
        setActiveTransitLine(null);
      }
    }
  }

  async function handleTransitStopPressAsync(stop: TransitStop) {
    setSelectedTransitStop(stop);
    setAvailableLines([]);
    setActiveTransitLine(null);
    if (stop.layer === 'rail' || !amapKey) return;

    setLineLoading(true);
    try {
      const query = new URLSearchParams({
        key: amapKey,
        city: stop.citycode || stop.adcode,
        keywords: stop.name,
        offset: '100',
        page: '1',
      });
      type AmapBusStop = {
        location?: string;
        buslines?: TransitLineSummary[];
      };
      const payload = await fetchAmapJsonAsync<AmapBusStop>(
        `${AMAP_STOP_ENDPOINT}?${query}`,
        new AbortController().signal,
      );
      const matched = (payload.busstops ?? [])
        .map((item) => ({ item, coordinate: parseAmapCoordinate(item.location) }))
        .filter((item): item is { item: AmapBusStop; coordinate: LatLng } => Boolean(item.coordinate))
        .sort(
          (left, right) =>
            getDistanceMeters(left.coordinate, stop.coordinate) -
            getDistanceMeters(right.coordinate, stop.coordinate),
        )[0]?.item;
      const uniqueLines = new Map<string, TransitLineSummary>();
      (matched?.buslines ?? []).forEach((line) => {
        if (line.id && line.name) uniqueLines.set(line.id, line);
      });
      setAvailableLines(Array.from(uniqueLines.values()));
    } catch (error) {
      setTrafficStatus(error instanceof Error ? error.message : '途经线路加载失败');
    } finally {
      setLineLoading(false);
    }
  }

  async function showTransitLineAsync(line: TransitLineSummary) {
    if (!amapKey) return;
    setLineLoading(true);
    try {
      const query = new URLSearchParams({ key: amapKey, id: line.id, extensions: 'all' });
      type AmapBusLine = TransitLineSummary & { polyline?: string; uicolor?: string };
      const payload = await fetchAmapJsonAsync<AmapBusLine>(
        `${AMAP_LINE_ENDPOINT}?${query}`,
        new AbortController().signal,
      );
      const detail = payload.buslines?.[0];
      const coordinates = (detail?.polyline ?? '')
        .split(';')
        .map(parseAmapCoordinate)
        .filter((coordinate): coordinate is LatLng => Boolean(coordinate));
      if (coordinates.length < 2) throw new Error('这条线路暂未返回可绘制轨迹');
      const nextLine = {
        id: line.id,
        name: detail?.name || line.name,
        color: normalizeLineColor(detail?.uicolor),
        coordinates,
      };
      setActiveTransitLine(nextLine);
      mapRef.current?.fitToCoordinates(coordinates, {
        edgePadding: { top: 110, right: 40, bottom: 260, left: 40 },
        animated: true,
      });
    } catch (error) {
      setTrafficStatus(error instanceof Error ? error.message : '线路轨迹加载失败');
    } finally {
      setLineLoading(false);
    }
  }

  async function handleTrackingToggle(nextEnabled: boolean) {
    if (!nextEnabled) {
      foregroundSubscriptionRef.current?.remove();
      foregroundSubscriptionRef.current = null;

      if (!isRunningInExpoGo()) {
        const [isGeofenceRegistered, isBackgroundLocationRunning] = await Promise.all([
          Location.hasStartedGeofencingAsync(GEOFENCE_TASK_NAME),
          Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME),
        ]);
        if (isGeofenceRegistered) await Location.stopGeofencingAsync(GEOFENCE_TASK_NAME);
        if (isBackgroundLocationRunning) {
          await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME);
        }
      }
      trackingEnabledRef.current = false;
      trackingModeRef.current = 'off';
      insideRegionRef.current = false;
      setTrackingEnabled(false);
      await Promise.all([
        AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'false'),
        AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0'),
      ]);
      setStatusMessage('位置监听已关闭');
      return;
    }

    let hasSeenDisclosure: string | null = null;
    try {
      hasSeenDisclosure = await AsyncStorage.getItem(PERMISSION_DISCLOSURE_STORAGE_KEY);
    } catch {
      // 即使本地存储暂时异常，也继续展示说明，避免绕过权限解释。
    }
    if (!hasSeenDisclosure) {
      setPermissionGuideVisible(true);
      setStatusMessage('请先阅读后台定位和通知说明');
      return;
    }

    setStatusMessage('正在申请后台定位权限…');
    try {
      // Expo Go 的原生 Info.plist 无法应用本项目的“始终定位”配置，
      // 因此前台使用 watchPositionAsync，独立构建才启用后台 Geofencing。
      if (isRunningInExpoGo()) {
        await startExpoGoForegroundTrackingAsync();
        return;
      }

      const taskManagerAvailable = await TaskManager.isAvailableAsync();
      if (!taskManagerAvailable) {
        setStatusMessage('Expo Go 无法后台监听，请使用开发构建测试');
        return;
      }

      const permissionsReady = await prepareBackgroundPermissionsAsync();
      if (!permissionsReady) return;

      trackingEnabledRef.current = true;
      trackingModeRef.current = 'geofence';
      setTrackingEnabled(true);
      await refreshCurrentLocationAsync();
      await registerGeofenceAsync();
      await evaluateCurrentPositionNowAsync();
    } catch (error) {
      trackingEnabledRef.current = false;
      setTrackingEnabled(false);
      setStatusMessage(
        error instanceof Error ? `启动监听失败：${error.message}` : '启动监听失败',
      );
    }
  }

  async function confirmPermissionDisclosureAsync() {
    await AsyncStorage.setItem(PERMISSION_DISCLOSURE_STORAGE_KEY, 'accepted');
    setPermissionGuideVisible(false);
    await handleTrackingToggle(true);
  }

  function persistAlarmSettings(
    nextAlarmCenter: LatLng | null,
    nextDisplayCenter: LatLng | null,
    nextRadius: number,
    stationName: string,
  ) {
    const settings: PersistedAlarmSettings = {
      center: nextAlarmCenter,
      displayCenter: nextDisplayCenter,
      coordinateVersion: 2,
      mapCoordinateMode: mapCoordinateModeRef.current,
      centerSource: centerSourceRef.current,
      radius: nextRadius,
      stationName,
    };
    void AsyncStorage.setItem(ALARM_SETTINGS_STORAGE_KEY, JSON.stringify(settings)).catch(
      () => setStatusMessage('设置已生效，但暂时无法保存到本机'),
    );
  }

  function setAlarmCenter(
    nextDisplayCenter: LatLng,
    stationName?: string,
    coordinateSource: 'map' | 'gps' = 'map',
  ) {
    const nextStationName = stationName ?? '';
    const nextAlarmCenter =
      coordinateSource === 'gps'
        ? nextDisplayCenter
        : alarmCoordinateFromMap(nextDisplayCenter);
    centerRef.current = nextAlarmCenter;
    displayCenterRef.current = nextDisplayCenter;
    centerSourceRef.current = coordinateSource;
    insideRegionRef.current = false;
    void Promise.all([
      AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'false'),
      AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0'),
    ]);
    setCenter(nextDisplayCenter);
    setSavedStationName(nextStationName);
    persistAlarmSettings(
      nextAlarmCenter,
      nextDisplayCenter,
      radiusRef.current,
      nextStationName,
    );

    if (currentLocationRef.current) {
      setDistance(getDistanceMeters(currentLocationRef.current, nextAlarmCenter));
    }
    void refreshDistanceToCenterAsync(nextAlarmCenter).catch(() => undefined);

    if (trackingModeRef.current === 'geofence') {
      setStatusMessage('正在更新后台提醒区域…');
      void registerGeofenceAsync(nextAlarmCenter, radiusRef.current)
        .then(() => evaluateCurrentPositionNowAsync(nextAlarmCenter, radiusRef.current))
        .catch((error) => {
          setStatusMessage(
            error instanceof Error ? `更新区域失败：${error.message}` : '更新区域失败',
          );
        });
    } else {
      setStatusMessage(
        trackingModeRef.current === 'foreground'
          ? 'Expo Go 前台监听中；锁屏后台需开发构建'
          : stationName
            ? `已将“${stationName}”设为提醒中心，打开监听后生效`
            : '提醒区域已设置，打开右上角开关开始监测',
      );
    }
  }

  function handleMapPress(event: MapPressEvent) {
    setAlarmCenter(event.nativeEvent.coordinate);
  }

  function selectDestinationStation(stop: TransitStop) {
    stationSearchAbortRef.current?.abort();
    suppressNextStationSearchRef.current = true;
    setStationQuery(stop.name);
    setStationSearchResults([]);
    setStationSearchMessage('');
    setTrafficPanelOpen(false);
    // 高德结果已转换为 WGS-84，原生 MapKit 搜索也来自 GPS 坐标空间。
    setAlarmCenter(stop.coordinate, stop.name, 'gps');
    mapRef.current?.animateToRegion(
      {
        ...stop.coordinate,
        latitudeDelta: stop.layer === 'bus' ? 0.012 : 0.025,
        longitudeDelta: stop.layer === 'bus' ? 0.012 : 0.025,
      },
      550,
    );
  }

  function handleRadiusChange(nextRadius: number) {
    radiusRef.current = nextRadius;
    setRadius(nextRadius);
    if (currentLocationRef.current && centerRef.current) {
      setDistance(getDistanceMeters(currentLocationRef.current, centerRef.current));
    }
  }

  function handleRadiusComplete(nextRadius: number) {
    insideRegionRef.current = false;
    void Promise.all([
      AsyncStorage.setItem(BACKGROUND_INSIDE_STORAGE_KEY, 'false'),
      AsyncStorage.setItem(INSIDE_CONFIRMATION_STORAGE_KEY, '0'),
    ]);
    persistAlarmSettings(
      centerRef.current,
      displayCenterRef.current,
      nextRadius,
      savedStationName,
    );
    if (trackingModeRef.current !== 'geofence' || !centerRef.current) return;
    setStatusMessage('正在更新后台提醒半径…');
    void registerGeofenceAsync(centerRef.current, nextRadius)
      .then(() => evaluateCurrentPositionNowAsync(centerRef.current, nextRadius))
      .catch((error) => {
        setStatusMessage(
          error instanceof Error ? `更新半径失败：${error.message}` : '更新半径失败',
        );
      });
  }

  function stopAlarm() {
    Vibration.cancel();
    setAlarmActive(false);
    void Notifications.dismissAllNotificationsAsync();
    setStatusMessage(
      trackingEnabledRef.current ? '闹钟已关闭，位置监听仍在运行' : '闹钟已关闭',
    );
  }

  return (
    <View style={styles.container}>
      <StatusBar style="dark" />
      {process.env.EXPO_OS === 'android' ? (
        <View style={styles.androidMapFallback}>
          <View style={styles.androidMapFallbackGlow} />
          <Text selectable style={styles.androidMapFallbackEyebrow}>ANDROID 安全模式</Text>
          <Text selectable style={styles.androidMapFallbackTitle}>
            搜索目标站后即可开启提醒
          </Text>
          <Text selectable style={styles.androidMapFallbackBody}>
            此测试包暂不加载需要 Google Maps Key 的原生地图，以避免旧版 APK 启动闪退。站点搜索、后台定位、距离判断和通知仍可测试。
          </Text>
          {savedStationName || center ? (
            <View style={styles.androidDestinationCard}>
              <Text selectable style={styles.androidDestinationLabel}>当前终点</Text>
              <Text selectable style={styles.androidDestinationName}>
                {savedStationName || '已选择坐标位置'}
              </Text>
              <Text selectable style={styles.androidDestinationMeta}>
                提醒半径 {radius} 米
                {distance !== null ? ` · 距离约 ${Math.round(distance)} 米` : ''}
              </Text>
            </View>
          ) : null}
        </View>
      ) : (
        <MapView
          ref={mapRef}
          style={StyleSheet.absoluteFill}
          initialRegion={{
            latitude: 31.2304,
            longitude: 121.4737,
            latitudeDelta: 0.08,
            longitudeDelta: 0.08,
          }}
          showsUserLocation={trackingEnabled}
          showsMyLocationButton={trackingEnabled}
          onUserLocationChange={handleMapUserLocationChange}
          onPress={handleMapPress}
          onRegionChangeComplete={scheduleTransitLoad}
          accessibilityLabel="地图，点击任意位置可设置提醒中心"
        >
          {activeTransitLine ? (
            <Polyline
              coordinates={activeTransitLine.coordinates}
              strokeColor={activeTransitLine.color}
              strokeWidth={6}
              lineCap="round"
              lineJoin="round"
              zIndex={4}
            />
          ) : null}
          {transitStops.map((stop) => (
            <Marker
              key={`${stop.layer}:${stop.id}`}
              coordinate={stop.coordinate}
              title={stop.name}
              description={
                stop.layer === 'rail'
                  ? '高铁/铁路站'
                  : stop.layer === 'subway'
                    ? '地铁站 · 点击查看线路'
                    : '公交站 · 点击查看线路'
              }
              pinColor={
                stop.layer === 'rail'
                  ? '#7C3AED'
                  : stop.layer === 'subway'
                    ? '#2563EB'
                    : '#16A34A'
              }
              tracksViewChanges={false}
              zIndex={stop.layer === 'rail' ? 3 : 2}
              onPress={(event) => {
                event.stopPropagation();
                void handleTransitStopPressAsync(stop);
              }}
            />
          ))}
          {center ? (
            <>
              <Marker
                coordinate={center}
                pinColor="#F97316"
                title="提醒中心"
                description={`半径 ${radius} 米`}
              />
              <Circle
                center={center}
                radius={radius}
                fillColor="rgba(249, 115, 22, 0.24)"
                strokeColor="rgba(234, 88, 12, 0.98)"
                strokeWidth={5}
              />
            </>
          ) : null}
        </MapView>
      )}

      <View style={[styles.destinationSearchBar, { top: Math.max(insets.top, 12) }]}>
        <Text selectable style={styles.searchGlyph}>⌕</Text>
        <TextInput
          value={stationQuery}
          onChangeText={setStationQuery}
          onFocus={() => setTrafficPanelOpen(false)}
          autoCorrect={false}
          returnKeyType="search"
          editable
          placeholder="搜索高铁站、地铁站或公交站"
          placeholderTextColor="#94A3B8"
          style={styles.destinationSearchInput}
          accessibilityLabel="搜索目标站"
          accessibilityHint="输入站名并从结果中选择"
        />
        {stationSearchLoading ? <ActivityIndicator size="small" color="#EA580C" /> : null}
        {!stationSearchLoading && stationQuery ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清空搜索"
            onPress={() => {
              setStationQuery('');
              setStationSearchResults([]);
              setStationSearchMessage('');
            }}
            style={styles.clearSearchButton}
          >
            <Text selectable style={styles.clearSearchText}>×</Text>
          </Pressable>
        ) : null}
      </View>

      {stationQuery && (stationSearchResults.length > 0 || stationSearchMessage) ? (
        <View style={[styles.searchResultsCard, { top: Math.max(insets.top, 12) + 56 }]}>
          {stationSearchMessage ? (
            <Text selectable style={styles.searchMessage}>{stationSearchMessage}</Text>
          ) : null}
          {stationSearchResults.length > 0 ? (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.searchResultsContent}
            >
              {stationSearchResults.map((stop) => (
                <Pressable
                  key={`search:${stop.layer}:${stop.id}`}
                  accessibilityRole="button"
                  onPress={() => selectDestinationStation(stop)}
                  style={({ pressed }) => [
                    styles.searchResultRow,
                    pressed && styles.compactButtonPressed,
                  ]}
                >
                  <View
                    style={[
                      styles.searchResultDot,
                      {
                        backgroundColor:
                          stop.layer === 'rail'
                            ? '#7C3AED'
                            : stop.layer === 'subway'
                              ? '#2563EB'
                              : '#16A34A',
                      },
                    ]}
                  />
                  <View style={styles.searchResultCopy}>
                    <Text selectable numberOfLines={1} style={styles.searchResultName}>
                      {stop.name}
                    </Text>
                    <Text selectable numberOfLines={1} style={styles.searchResultMeta}>
                      {stop.cityname ? `${stop.cityname} · ` : ''}
                      {stop.address || (stop.layer === 'rail' ? '铁路站' : stop.layer === 'subway' ? '地铁站' : '公交站')}
                    </Text>
                  </View>
                  <Text selectable style={styles.chooseStationText}>设为终点</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="交通图层"
        onPress={() => setTrafficPanelOpen((open) => !open)}
        style={({ pressed }) => [
          styles.trafficButton,
          { top: Math.max(insets.top, 12) + 62 },
          pressed && styles.compactButtonPressed,
        ]}
      >
        <Text selectable style={styles.trafficButtonTitle}>交通图层</Text>
        <Text selectable style={styles.trafficButtonCount}>
          {trafficLoading ? '加载中' : `${transitStops.length} 站`}
        </Text>
      </Pressable>

      {trafficPanelOpen ? (
        <View style={[styles.trafficPanel, { top: Math.max(insets.top, 12) + 120 }]}>
          <Text selectable style={styles.panelTitle}>全国高铁 · 城市公交地铁</Text>
          {!amapKey ? (
            <Text selectable style={styles.panelHelp}>
              站点搜索已使用系统地图，无需填写 Key。批量交通图层和线路可视化仍由开发者统一配置。
            </Text>
          ) : (
            <>
              <View style={styles.layerRow}>
                <View style={styles.layerLabelRow}>
                  <View style={[styles.layerDot, { backgroundColor: '#7C3AED' }]} />
                  <Text selectable style={styles.layerLabel}>高铁/铁路站（全国）</Text>
                </View>
                <Switch
                  value={trafficLayers.rail}
                  onValueChange={(value) => toggleTrafficLayer('rail', value)}
                  accessibilityLabel="显示全国高铁和铁路站"
                />
              </View>
              <View style={styles.layerRow}>
                <View style={styles.layerLabelRow}>
                  <View style={[styles.layerDot, { backgroundColor: '#2563EB' }]} />
                  <Text selectable style={styles.layerLabel}>地铁站（8 城）</Text>
                </View>
                <Switch
                  value={trafficLayers.subway}
                  onValueChange={(value) => toggleTrafficLayer('subway', value)}
                  accessibilityLabel="显示八个城市的地铁站"
                />
              </View>
              <View style={styles.layerRow}>
                <View style={styles.layerLabelRow}>
                  <View style={[styles.layerDot, { backgroundColor: '#16A34A' }]} />
                  <Text selectable style={styles.layerLabel}>公交站（8 城）</Text>
                </View>
                <Switch
                  value={trafficLayers.bus}
                  onValueChange={(value) => toggleTrafficLayer('bus', value)}
                  accessibilityLabel="显示八个城市的公交站"
                />
              </View>
            </>
          )}
          <View style={styles.trafficStatusRow}>
            {trafficLoading ? <ActivityIndicator size="small" color="#EA580C" /> : null}
            <Text selectable style={styles.trafficStatusText}>{trafficStatus}</Text>
          </View>
          <Text selectable style={styles.panelFootnote}>
            公交站需放大地图；点击站点后选择线路即可绘制。
          </Text>
        </View>
      ) : null}

      <View style={[styles.trackingToggle, { top: Math.max(insets.top, 12) + 62 }]}>
        <View style={styles.toggleCopy}>
          <Text selectable style={styles.toggleTitle}>位置监听</Text>
          <Text selectable style={styles.toggleState}>
            {trackingEnabled ? '已开启' : '已关闭'}
          </Text>
        </View>
        <Switch
          value={trackingEnabled}
          onValueChange={(value) => void handleTrackingToggle(value)}
          trackColor={{ false: '#CBD5E1', true: '#FDBA74' }}
          thumbColor={trackingEnabled ? '#EA580C' : '#F8FAFC'}
          ios_backgroundColor="#CBD5E1"
          accessibilityLabel="位置监听"
          accessibilityHint="开启后在后台监测是否进入提醒区域"
        />
      </View>

      {selectedTransitStop ? (
        <View
          style={[
            styles.stationCard,
            { bottom: Math.max(insets.bottom, 16) + 205 },
          ]}
        >
          <View style={styles.stationHeader}>
            <View style={styles.stationTitleGroup}>
              <Text selectable numberOfLines={1} style={styles.stationTitle}>
                {selectedTransitStop.name}
              </Text>
              <Text selectable numberOfLines={1} style={styles.stationMeta}>
                {selectedTransitStop.cityname || selectedTransitStop.address}
                {activeTransitLine ? ` · 已显示 ${activeTransitLine.name}` : ''}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭站点信息"
              onPress={() => {
                setSelectedTransitStop(null);
                setAvailableLines([]);
                setActiveTransitLine(null);
              }}
              style={styles.closeStationButton}
            >
              <Text selectable style={styles.closeStationText}>×</Text>
            </Pressable>
          </View>
          {lineLoading ? <ActivityIndicator color="#EA580C" /> : null}
          {!lineLoading && selectedTransitStop.layer === 'rail' ? (
            <Text selectable style={styles.stationHint}>
              高德铁路站点接口不提供全国铁路轨迹；公交和地铁线路可直接绘制。
            </Text>
          ) : null}
          {!lineLoading && selectedTransitStop.layer !== 'rail' && availableLines.length === 0 ? (
            <Text selectable style={styles.stationHint}>暂未查到途经线路</Text>
          ) : null}
          {availableLines.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.lineList}
            >
              {availableLines.map((line) => (
                <Pressable
                  key={line.id}
                  accessibilityRole="button"
                  onPress={() => void showTransitLineAsync(line)}
                  style={({ pressed }) => [
                    styles.lineChip,
                    activeTransitLine?.id === line.id && styles.lineChipActive,
                    pressed && styles.compactButtonPressed,
                  ]}
                >
                  <Text
                    selectable
                    numberOfLines={1}
                    style={[
                      styles.lineChipText,
                      activeTransitLine?.id === line.id && styles.lineChipTextActive,
                    ]}
                  >
                    {line.name}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.controlCard, { bottom: Math.max(insets.bottom, 16) }]}>
        <View style={styles.cardHeader}>
          <Text selectable style={styles.cardTitle}>提醒半径</Text>
          <Text selectable style={styles.radiusValue}>{radius} 米</Text>
        </View>

        <Slider
          style={styles.slider}
          minimumValue={MIN_RADIUS_METERS}
          maximumValue={MAX_RADIUS_METERS}
          step={50}
          value={radius}
          minimumTrackTintColor="#F97316"
          maximumTrackTintColor="#FED7AA"
          thumbTintColor="#EA580C"
          onValueChange={handleRadiusChange}
          onSlidingComplete={handleRadiusComplete}
          accessibilityLabel="提醒半径"
          accessibilityValue={{ text: `${radius} 米` }}
        />

        <View style={styles.rangeRow}>
          <Text selectable style={styles.rangeText}>100m</Text>
          <Text selectable style={styles.rangeText}>2000m</Text>
        </View>

        <Text selectable style={styles.statusText}>{statusMessage}</Text>
        {needsSettings ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void Linking.openSettings()}
            style={({ pressed }) => [
              styles.settingsButton,
              pressed && styles.compactButtonPressed,
            ]}
          >
            <Text selectable style={styles.settingsButtonText}>打开系统设置</Text>
          </Pressable>
        ) : null}
        {distance !== null ? (
          <Text selectable style={styles.distanceText}>
            设置时距离中心 {Math.round(distance)} 米
          </Text>
        ) : null}
      </View>

      {permissionGuideVisible ? (
        <View style={styles.permissionOverlay} accessibilityViewIsModal>
          <View style={styles.permissionCard}>
            <Text selectable style={styles.permissionEyebrow}>开启前请确认</Text>
            <Text selectable style={styles.permissionTitle}>让地区闹钟在后台守着终点</Text>
            <Text selectable style={styles.permissionBody}>
              即使 App 没有显示，地区闹钟也需要读取你的位置，用来判断是否进入所选提醒区域。位置只在手机本机参与判断，本版本不会保存或上传你的移动轨迹。
            </Text>
            <Text selectable style={styles.permissionBody}>
              接下来系统会询问通知、精确定位和“始终”定位权限。你可以随时用右上角开关停止监听。
            </Text>
            <Text selectable style={styles.permissionNote}>
              iPhone 锁屏时由系统通知发声和震动；打开通知后，App 会持续震动，直到你手动停止。静音或专注模式可能影响普通通知。
            </Text>
            <View style={styles.permissionActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setPermissionGuideVisible(false);
                  setStatusMessage('位置监听尚未开启');
                }}
                style={({ pressed }) => [
                  styles.permissionSecondaryButton,
                  pressed && styles.compactButtonPressed,
                ]}
              >
                <Text selectable style={styles.permissionSecondaryText}>暂不开启</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => void confirmPermissionDisclosureAsync()}
                style={({ pressed }) => [
                  styles.permissionPrimaryButton,
                  pressed && styles.compactButtonPressed,
                ]}
              >
                <Text selectable style={styles.permissionPrimaryText}>同意并继续</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {alarmActive ? (
        <View style={styles.alarmOverlay}>
          <View style={styles.alarmCard}>
            <Text selectable style={styles.alarmEyebrow}>已进入提醒区域</Text>
            <Text selectable style={styles.alarmTitle}>快到了，醒一醒</Text>
            <Text selectable style={styles.alarmBody}>
              手机会持续震动，直到你手动关闭闹钟。
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="停止闹钟"
              onPress={stopAlarm}
              style={({ pressed }) => [
                styles.stopAlarmButton,
                pressed && styles.stopAlarmButtonPressed,
              ]}
            >
              <Text selectable style={styles.stopAlarmText}>停止闹钟</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <RegionAlarmScreen />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#E2E8F0',
  },
  androidMapFallback: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 28,
    paddingBottom: 100,
    overflow: 'hidden',
    backgroundColor: '#171A1F',
  },
  androidMapFallbackGlow: {
    position: 'absolute',
    width: 360,
    height: 360,
    borderRadius: 180,
    backgroundColor: 'rgba(148, 163, 184, 0.12)',
  },
  androidMapFallbackEyebrow: {
    color: '#94A3B8',
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 1.6,
  },
  androidMapFallbackTitle: {
    color: '#F8FAFC',
    fontSize: 25,
    lineHeight: 32,
    fontWeight: '900',
    textAlign: 'center',
  },
  androidMapFallbackBody: {
    maxWidth: 390,
    color: '#CBD5E1',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  androidDestinationCard: {
    width: '100%',
    maxWidth: 390,
    gap: 4,
    padding: 16,
    marginTop: 10,
    borderWidth: 1,
    borderColor: 'rgba(148, 163, 184, 0.28)',
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(30, 41, 59, 0.78)',
  },
  androidDestinationLabel: {
    color: '#94A3B8',
    fontSize: 11,
    fontWeight: '700',
  },
  androidDestinationName: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '900',
  },
  androidDestinationMeta: {
    color: '#FDBA74',
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  destinationSearchBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 30,
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.98)',
    boxShadow: '0 6px 24px rgba(30, 41, 59, 0.22)',
  },
  searchGlyph: {
    color: '#EA580C',
    fontSize: 27,
    lineHeight: 30,
    fontWeight: '700',
  },
  destinationSearchInput: {
    flex: 1,
    minHeight: 48,
    color: '#0F172A',
    fontSize: 16,
    fontWeight: '600',
  },
  clearSearchButton: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 15,
    backgroundColor: '#F1F5F9',
  },
  clearSearchText: {
    color: '#64748B',
    fontSize: 22,
    lineHeight: 24,
  },
  searchResultsCard: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 29,
    maxHeight: 330,
    overflow: 'hidden',
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.99)',
    boxShadow: '0 10px 32px rgba(30, 41, 59, 0.25)',
  },
  searchResultsContent: {
    paddingVertical: 6,
  },
  searchMessage: {
    padding: 16,
    color: '#9A3412',
    fontSize: 13,
    fontWeight: '600',
  },
  searchResultRow: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#E2E8F0',
  },
  searchResultDot: {
    width: 11,
    height: 11,
    borderRadius: 6,
  },
  searchResultCopy: {
    flex: 1,
    gap: 3,
  },
  searchResultName: {
    color: '#0F172A',
    fontSize: 15,
    fontWeight: '800',
  },
  searchResultMeta: {
    color: '#64748B',
    fontSize: 12,
  },
  chooseStationText: {
    color: '#EA580C',
    fontSize: 12,
    fontWeight: '800',
  },
  trafficButton: {
    position: 'absolute',
    left: 16,
    minWidth: 108,
    gap: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    boxShadow: '0 5px 20px rgba(30, 41, 59, 0.18)',
  },
  trafficButtonTitle: {
    color: '#1E293B',
    fontSize: 14,
    fontWeight: '800',
  },
  trafficButtonCount: {
    color: '#64748B',
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  trafficPanel: {
    position: 'absolute',
    left: 16,
    width: 284,
    gap: 10,
    padding: 14,
    borderRadius: 20,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.97)',
    boxShadow: '0 8px 28px rgba(30, 41, 59, 0.22)',
  },
  panelTitle: {
    color: '#0F172A',
    fontSize: 16,
    fontWeight: '800',
  },
  panelHelp: {
    color: '#475569',
    fontSize: 12,
    lineHeight: 18,
  },
  layerRow: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  layerLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  layerDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  layerLabel: {
    color: '#334155',
    fontSize: 13,
    fontWeight: '700',
  },
  trafficStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  trafficStatusText: {
    flex: 1,
    color: '#9A3412',
    fontSize: 12,
    fontWeight: '600',
  },
  panelFootnote: {
    color: '#64748B',
    fontSize: 11,
    lineHeight: 16,
  },
  compactButtonPressed: {
    opacity: 0.72,
  },
  trackingToggle: {
    position: 'absolute',
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    boxShadow: '0 5px 20px rgba(124, 45, 18, 0.18)',
  },
  toggleCopy: {
    gap: 1,
  },
  toggleTitle: {
    color: '#431407',
    fontSize: 14,
    fontWeight: '700',
  },
  toggleState: {
    color: '#9A3412',
    fontSize: 11,
  },
  stationCard: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 9,
    padding: 14,
    borderRadius: 20,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.97)',
    boxShadow: '0 8px 26px rgba(30, 41, 59, 0.22)',
  },
  stationHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  stationTitleGroup: {
    flex: 1,
    gap: 2,
  },
  stationTitle: {
    color: '#0F172A',
    fontSize: 16,
    fontWeight: '800',
  },
  stationMeta: {
    color: '#64748B',
    fontSize: 12,
  },
  closeStationButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    backgroundColor: '#F1F5F9',
  },
  closeStationText: {
    color: '#475569',
    fontSize: 24,
    lineHeight: 26,
    fontWeight: '500',
  },
  stationHint: {
    color: '#64748B',
    fontSize: 12,
    lineHeight: 17,
  },
  lineList: {
    gap: 8,
    paddingRight: 6,
  },
  lineChip: {
    maxWidth: 180,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 14,
    backgroundColor: '#F8FAFC',
  },
  lineChipActive: {
    borderColor: '#2563EB',
    backgroundColor: '#2563EB',
  },
  lineChipText: {
    color: '#334155',
    fontSize: 12,
    fontWeight: '700',
  },
  lineChipTextActive: {
    color: '#FFFFFF',
  },
  controlCard: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 8,
    padding: 18,
    borderRadius: 24,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    boxShadow: '0 8px 30px rgba(124, 45, 18, 0.18)',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  cardTitle: {
    color: '#431407',
    fontSize: 17,
    fontWeight: '700',
  },
  radiusValue: {
    color: '#EA580C',
    fontSize: 17,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  slider: {
    width: '100%',
    height: 34,
  },
  rangeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  rangeText: {
    color: '#9A3412',
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  statusText: {
    color: '#7C2D12',
    fontSize: 14,
    fontWeight: '600',
  },
  distanceText: {
    color: '#9A3412',
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  settingsButton: {
    alignSelf: 'flex-start',
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderRadius: 12,
    borderCurve: 'continuous',
    backgroundColor: '#FFEDD5',
  },
  settingsButtonText: {
    color: '#C2410C',
    fontSize: 13,
    fontWeight: '800',
  },
  permissionOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 80,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 22,
    backgroundColor: 'rgba(15, 23, 42, 0.76)',
  },
  permissionCard: {
    width: '100%',
    gap: 12,
    padding: 24,
    borderRadius: 28,
    borderCurve: 'continuous',
    backgroundColor: '#FFFFFF',
    boxShadow: '0 18px 50px rgba(0, 0, 0, 0.3)',
  },
  permissionEyebrow: {
    color: '#EA580C',
    fontSize: 13,
    fontWeight: '800',
  },
  permissionTitle: {
    color: '#0F172A',
    fontSize: 24,
    lineHeight: 31,
    fontWeight: '900',
  },
  permissionBody: {
    color: '#334155',
    fontSize: 15,
    lineHeight: 22,
  },
  permissionNote: {
    padding: 12,
    borderRadius: 14,
    borderCurve: 'continuous',
    color: '#9A3412',
    backgroundColor: '#FFF7ED',
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '600',
  },
  permissionActions: {
    flexDirection: 'row',
    gap: 10,
    paddingTop: 4,
  },
  permissionSecondaryButton: {
    flex: 1,
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    borderCurve: 'continuous',
    backgroundColor: '#F1F5F9',
  },
  permissionSecondaryText: {
    color: '#475569',
    fontSize: 15,
    fontWeight: '800',
  },
  permissionPrimaryButton: {
    flex: 1.35,
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    borderCurve: 'continuous',
    backgroundColor: '#EA580C',
  },
  permissionPrimaryText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  alarmOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 100,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: 'rgba(67, 20, 7, 0.82)',
  },
  alarmCard: {
    width: '100%',
    gap: 14,
    padding: 28,
    borderRadius: 30,
    borderCurve: 'continuous',
    backgroundColor: '#FFF7ED',
    boxShadow: '0 18px 50px rgba(0, 0, 0, 0.32)',
  },
  alarmEyebrow: {
    color: '#EA580C',
    fontSize: 15,
    fontWeight: '800',
  },
  alarmTitle: {
    color: '#431407',
    fontSize: 32,
    fontWeight: '900',
    lineHeight: 39,
  },
  alarmBody: {
    color: '#9A3412',
    fontSize: 16,
    lineHeight: 24,
  },
  stopAlarmButton: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 58,
    borderRadius: 18,
    borderCurve: 'continuous',
    backgroundColor: '#EA580C',
  },
  stopAlarmButtonPressed: {
    opacity: 0.78,
  },
  stopAlarmText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '800',
  },
});
