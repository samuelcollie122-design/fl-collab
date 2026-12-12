// Loads the built Stream Out VST3 the way a DAW would, plays a 440 Hz tone through it
// for a few seconds in real time, and checks that the audio passes through unchanged.
// Usage: StreamOutSelfTest "<path to FL Collab Stream Out.vst3>" [seconds]
#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_basics/juce_gui_basics.h>
#include <cmath>
#include <iostream>

int main (int argc, char* argv[])
{
    if (argc < 2)
    {
        std::cerr << "usage: StreamOutSelfTest <plugin.vst3> [seconds]\n";
        return 2;
    }
    const juce::String pluginPath = juce::String::fromUTF8 (argv[1]);
    const int seconds = argc > 2 ? juce::String (argv[2]).getIntValue() : 3;

    juce::ScopedJuceInitialiser_GUI juceInit;

    juce::VST3PluginFormat vst3;
    juce::OwnedArray<juce::PluginDescription> types;
    vst3.findAllTypesForFile (types, pluginPath);
    if (types.isEmpty())
    {
        std::cerr << "FAIL: no plugin found in " << pluginPath << "\n";
        return 1;
    }
    std::cout << "found: " << types[0]->name << " (" << types[0]->manufacturerName << ")\n";

    const double sr = 48000.0;
    const int block = 512;
    juce::String error;
    auto plugin = vst3.createInstanceFromDescription (*types[0], sr, block, error);
    if (plugin == nullptr)
    {
        std::cerr << "FAIL: could not load plugin: " << error << "\n";
        return 1;
    }

    plugin->setPlayConfigDetails (2, 2, sr, block);
    plugin->prepareToPlay (sr, block);

    juce::AudioBuffer<float> buf (2, block);
    juce::MidiBuffer midi;
    double phase = 0.0;
    const double inc = 2.0 * juce::MathConstants<double>::pi * 440.0 / sr;
    const int blocks = (int) (seconds * sr / block);
    int mismatches = 0;
    auto start = juce::Time::getMillisecondCounterHiRes();

    for (int b = 0; b < blocks; ++b)
    {
        std::vector<float> expected ((size_t) block);
        for (int i = 0; i < block; ++i)
        {
            const float v = (float) (0.5 * std::sin (phase));
            phase += inc;
            expected[(size_t) i] = v;
            buf.setSample (0, i, v);
            buf.setSample (1, i, v);
        }
        // FL calls prepareToPlay again from time to time with the same settings; that must not reconnect.
        if (b > 0 && b % 100 == 0)
            plugin->prepareToPlay (sr, block);
        plugin->processBlock (buf, midi);
        for (int i = 0; i < block; ++i)
            if (buf.getSample (0, i) != expected[(size_t) i] || buf.getSample (1, i) != expected[(size_t) i])
                ++mismatches;

        // Keep to real time so the plugin's sender behaves like it does in FL.
        const double due = start + (b + 1) * block * 1000.0 / sr;
        const double now = juce::Time::getMillisecondCounterHiRes();
        if (due > now)
            juce::Thread::sleep ((int) (due - now));
    }

    plugin->releaseResources();
    plugin.reset();

    std::cout << "processed " << blocks << " blocks; passthrough "
              << (mismatches == 0 ? "unchanged" : "CHANGED") << "\n";
    return mismatches == 0 ? 0 : 1;
}
