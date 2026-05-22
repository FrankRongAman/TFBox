{
  "targets": [
    {
      "target_name": "cursor_native",
      "sources": ["src/main.cc"],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "libraries": [
        "-ld3d11.lib",
        "-ldxgi.lib",
        "-ld3dcompiler.lib",
        "-luser32.lib",
        "-lgdi32.lib",
        "-lole32.lib",
        "-lwindowscodecs.lib",
        "-lShlwapi.lib"
      ],
      "cflags_cc!": ["-fno-exceptions"],
      "cflags_cc": ["-std:c++17"],
      "defines": ["NAPI_VERSION=8"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1,
          "RuntimeLibrary": 3,
          "LanguageStandard": "stdcpp17"
        }
      }
    }
  ]
}
