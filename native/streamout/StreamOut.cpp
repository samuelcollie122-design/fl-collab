// FL Collab Stream Out
// Put it on FL Studio's Master track. It passes audio through untouched and sends a copy
// of the mix to the FL Collab app on this PC (TCP 127.0.0.1:47820), which streams it to friends.
//
// Wire format (shared with flcapture and the app):
//   header: "FLCA" | u8 version=1 | u8 source (1=plugin, 2=app capture) | u16 channels | u32 sampleRate
//   then:   float32 little-endian interleaved frames, forever.
#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_basics/juce_gui_basics.h>
#include <atomic>
#include <vector>

namespace
{
constexpr int kDefaultPort = 47820;

// Same override as the app (FLCOLLAB_AUDIO_PORT), mainly for testing next to a running copy.
static int audioPort()
{
    const auto v = juce::SystemStats::getEnvironmentVariable ("FLCOLLAB_AUDIO_PORT", {}).getIntValue();
    return v > 0 && v < 65536 ? v : kDefaultPort;
}
constexpr int kFifoFrames = 48000; // ~1 s of stereo audio
}

//==============================================================================
// Sends audio from a lock-free FIFO on a background thread, so the audio thread never blocks.
class Sender : public juce::Thread
{
public:
    Sender() : juce::Thread ("FL Collab Stream Out") {}
    ~Sender() override { stopThread (3000); }

    void configure (double sampleRate)
    {
        // FL calls prepareToPlay often (loading a project, changing audio settings...).
        // Only reconnect when the sample rate in our header would actually change.
        if (rate.exchange ((int) sampleRate) != (int) sampleRate)
            reconnect.store (true);
    }

    // Called on the audio thread. All-or-nothing write; drops the block if the FIFO is full.
    void push (const juce::AudioBuffer<float>& buffer, int numSamples)
    {
        if (! connected.load (std::memory_order_relaxed))
            return;

        const int needed = numSamples * 2;
        int s1, n1, s2, n2;
        fifo.prepareToWrite (needed, s1, n1, s2, n2);
        if (n1 + n2 < needed)
        {
            dropped.fetch_add (numSamples, std::memory_order_relaxed);
            return;
        }

        const int nch = buffer.getNumChannels();
        const float* left = buffer.getReadPointer (0);
        const float* right = buffer.getReadPointer (nch > 1 ? 1 : 0);
        int i = 0;
        auto copy = [&] (int start, int count)
        {
            for (int k = 0; k < count; ++k, ++i)
                data[(size_t) (start + k)] = (i & 1) ? right[i >> 1] : left[i >> 1];
        };
        copy (s1, n1);
        copy (s2, n2);
        fifo.finishedWrite (n1 + n2);
    }

    bool isConnected() const { return connected.load(); }

    void run() override
    {
        std::vector<float> chunk (4096);

        while (! threadShouldExit())
        {
            if (rate.load() <= 0) // not prepared yet: the header needs the sample rate
            {
                wait (50);
                continue;
            }
            const bool settingsChanged = reconnect.exchange (false); // always clear it, also on the first connect
            if (socket == nullptr || settingsChanged)
            {
                connected.store (false);
                socket.reset();
                auto s = std::make_unique<juce::StreamingSocket>();
                if (! s->connect ("127.0.0.1", audioPort(), 300) || ! sendHeader (*s))
                {
                    wait (1000);
                    continue;
                }
                socket = std::move (s);
                discardFifo();
                connected.store (true);
            }

            const int ready = fifo.getNumReady() & ~1; // whole frames only
            if (ready < 256)
            {
                wait (3);
                continue;
            }

            const int toRead = juce::jmin (ready, (int) chunk.size());
            int s1, n1, s2, n2;
            fifo.prepareToRead (toRead, s1, n1, s2, n2);
            std::copy (data.begin() + s1, data.begin() + s1 + n1, chunk.begin());
            std::copy (data.begin() + s2, data.begin() + s2 + n2, chunk.begin() + n1);
            fifo.finishedRead (n1 + n2);

            const int bytes = (n1 + n2) * (int) sizeof (float);
            if (socket->write (chunk.data(), bytes) != bytes)
            {
                connected.store (false);
                socket.reset(); // app closed: try again in a moment
            }
        }
        connected.store (false);
    }

private:
    bool sendHeader (juce::StreamingSocket& s)
    {
        juce::MemoryOutputStream h;
        h.write ("FLCA", 4);
        h.writeByte (1);         // version
        h.writeByte (1);         // source: plugin
        h.writeShort (2);        // channels (little-endian)
        h.writeInt (rate.load()); // sample rate (little-endian)
        return s.write (h.getData(), (int) h.getDataSize()) == (int) h.getDataSize();
    }

    void discardFifo()
    {
        const int ready = fifo.getNumReady();
        int s1, n1, s2, n2;
        fifo.prepareToRead (ready, s1, n1, s2, n2);
        fifo.finishedRead (n1 + n2);
    }

    juce::AbstractFifo fifo { kFifoFrames * 2 };
    std::vector<float> data = std::vector<float> ((size_t) kFifoFrames * 2);
    std::unique_ptr<juce::StreamingSocket> socket;
    std::atomic<int> rate { 0 }; // set by prepareToPlay
    std::atomic<bool> reconnect { false };
    std::atomic<bool> connected { false };
    std::atomic<int64_t> dropped { 0 };
};

//==============================================================================
class StreamOutProcessor;

class StreamOutEditor : public juce::AudioProcessorEditor, private juce::Timer
{
public:
    StreamOutEditor (juce::AudioProcessor& p, Sender& s) : juce::AudioProcessorEditor (p), sender (s)
    {
        setSize (360, 130);
        startTimerHz (4);
    }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (juce::Colour (0xff14141b));
        auto r = getLocalBounds().reduced (16);
        g.setColour (juce::Colour (0xffe8e8f0));
        g.setFont (juce::FontOptions (18.0f, juce::Font::bold));
        g.drawText ("FL Collab Stream Out", r.removeFromTop (26), juce::Justification::left);

        const bool on = sender.isConnected();
        g.setColour (on ? juce::Colour (0xff5ad1b3) : juce::Colour (0xfff2b85b));
        g.setFont (juce::FontOptions (15.0f));
        g.drawText (on ? juce::String::fromUTF8 ("\xe2\x97\x8f  Sending audio to FL Collab")
                       : juce::String::fromUTF8 ("\xe2\x97\x8b  Waiting for the FL Collab app..."),
                    r.removeFromTop (28), juce::Justification::left);

        g.setColour (juce::Colour (0xff8d8da3));
        g.setFont (juce::FontOptions (13.0f));
        g.drawFittedText ("Keep this on the Master track. It doesn't change your sound.",
                          r, juce::Justification::topLeft, 2);
    }

private:
    void timerCallback() override { repaint(); }
    Sender& sender;
};

//==============================================================================
class StreamOutProcessor : public juce::AudioProcessor
{
public:
    StreamOutProcessor()
        : juce::AudioProcessor (BusesProperties()
                                    .withInput ("Input", juce::AudioChannelSet::stereo(), true)
                                    .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
    {
        sender.startThread();
    }

    ~StreamOutProcessor() override { sender.stopThread (3000); }

    const juce::String getName() const override { return "FL Collab Stream Out"; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return false; }
    double getTailLengthSeconds() const override { return 0.0; }

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock&) override {}
    void setStateInformation (const void*, int) override {}

    bool isBusesLayoutSupported (const BusesLayout& layouts) const override
    {
        const auto out = layouts.getMainOutputChannelSet();
        if (out != juce::AudioChannelSet::mono() && out != juce::AudioChannelSet::stereo())
            return false;
        return layouts.getMainInputChannelSet() == out;
    }

    void prepareToPlay (double sampleRate, int) override { sender.configure (sampleRate); }
    void releaseResources() override {}

    void processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override
    {
        juce::ScopedNoDenormals noDenormals;
        // Audio passes through unchanged; we only read it.
        if (buffer.getNumChannels() > 0 && buffer.getNumSamples() > 0)
            sender.push (buffer, buffer.getNumSamples());
    }

    bool hasEditor() const override { return true; }
    juce::AudioProcessorEditor* createEditor() override { return new StreamOutEditor (*this, sender); }

private:
    Sender sender;
    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (StreamOutProcessor)
};

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new StreamOutProcessor(); }
