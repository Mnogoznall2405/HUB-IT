Pod::Spec.new do |s|
  s.name = 'HubitIosPush'
  s.version = '1.0.0'
  s.summary = 'FCM token registration in HUB-IT'
  s.license = { :type => 'Proprietary' }
  s.author = 'HUB-IT'
  s.homepage = 'https://github.com/Mnogoznall2405/HUB-IT'
  s.source = { :git => 'https://github.com/Mnogoznall2405/HUB-IT.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'FirebaseMessaging', '~> 12.0'
  s.dependency 'FirebaseCore', '~> 12.0'
  s.source_files = '*.swift'
end
