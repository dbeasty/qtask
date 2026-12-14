require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'QtaskNative'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = package['author']
  s.homepage       = package['homepage']
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/dbeasty/qtask.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Built by scripts/build-mobile-core.sh from mobile/native/qtaskcore; not checked in.
  # `pod install` fails loudly without it, which is the point.
  s.vendored_frameworks = 'Qtaskcore.xcframework'
  s.preserve_paths = 'Qtaskcore.xcframework'

  # The Go runtime resolves host names through libresolv; zolik learned that the app
  # fails to link without it as soon as anything in the core touches the network stack.
  s.libraries = 'resolv'
  s.frameworks = 'CoreBluetooth'

  # Only this directory's own Swift: a `**` glob would reach into the framework above.
  s.source_files = "*.swift"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
