Pod::Spec.new do |s|
  s.name           = 'StationSearch'
  s.version        = '1.0.0'
  s.summary        = 'Native transit station search for Region Alarm'
  s.description    = 'Uses platform geocoding and local search without exposing a user API key.'
  s.author         = 'Region Alarm'
  s.homepage       = 'https://github.com/'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
  s.swift_version = '5.9'
end
