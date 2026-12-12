# Native parts of FL Collab:
#  - FLCollabStreamOut: VST3 plugin for FL's Master track; sends the mix to the FL Collab app
#  - StreamOutSelfTest: loads the built plugin and runs audio through it (for testing)
#  - flcapture: captures only FL Studio's audio (Windows process loopback) and sends it to the app
cmake_minimum_required(VERSION 3.22)
project(FLCollabNative VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

include(FetchContent)
FetchContent_Declare(
  JUCE
  GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
  GIT_TAG 9.0.7
  GIT_SHALLOW TRUE
)
FetchContent_MakeAvailable(JUCE)

# ---- Stream Out plugin ----
juce_add_plugin(FLCollabStreamOut
  COMPANY_NAME "FL Collab"
  BUNDLE_ID com.flcollab.streamout
  PLUGIN_MANUFACTURER_CODE Flcb
  PLUGIN_CODE Fstr
  FORMATS VST3
  PRODUCT_NAME "FL Collab Stream Out"
  IS_SYNTH FALSE
  NEEDS_MIDI_INPUT FALSE
  NEEDS_MIDI_OUTPUT FALSE
  IS_MIDI_EFFECT FALSE
  COPY_PLUGIN_AFTER_BUILD FALSE
  VST3_CATEGORIES Fx Tools)

target_sources(FLCollabStreamOut PRIVATE streamout/StreamOut.cpp)
target_compile_definitions(FLCollabStreamOut PUBLIC
  JUCE_WEB_BROWSER=0
  JUCE_USE_CURL=0
  JUCE_VST3_CAN_REPLACE_VST2=0)
target_link_libraries(FLCollabStreamOut
  PRIVATE juce::juce_audio_utils
  PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)

# ---- Self-test host ----
juce_add_console_app(StreamOutSelfTest PRODUCT_NAME "StreamOutSelfTest")
target_sources(StreamOutSelfTest PRIVATE streamout/SelfTest.cpp)
target_compile_definitions(StreamOutSelfTest PRIVATE
  JUCE_PLUGINHOST_VST3=1
  JUCE_WEB_BROWSER=0
  JUCE_USE_CURL=0)
target_link_libraries(StreamOutSelfTest
  PRIVATE juce::juce_audio_processors juce::juce_gui_basics
  PUBLIC juce::juce_recommended_config_flags)

# ---- FL-only audio capture helper ----
add_executable(flcapture flcapture/flcapture.cpp)
target_compile_definitions(flcapture PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_link_libraries(flcapture PRIVATE ole32 ws2_32 mmdevapi)

# ---- Virtual MIDI port for the FL Collab follow-along script (uses loopMIDI's driver) ----
add_executable(flmidi flmidi/flmidi.cpp)
target_compile_definitions(flmidi PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
