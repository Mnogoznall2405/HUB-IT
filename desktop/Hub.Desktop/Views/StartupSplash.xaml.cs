using System.ComponentModel;
using System.Diagnostics;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;
using Brush = System.Windows.Media.Brush;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using Pen = System.Windows.Media.Pen;
using Point = System.Windows.Point;
using SystemColors = System.Windows.SystemColors;
using UserControl = System.Windows.Controls.UserControl;

namespace Hub.Desktop.Views;

public partial class StartupSplash : UserControl
{
    private readonly record struct Particle(Point Ring, Point Contact, double Angle, double Delay, double Distance, double Twist);

    // Same 512-unit circuit and terminal pads as the HUB sign-in scene.
    private static readonly PathGeometry Circuit = PathGeometry.CreateFromGeometry(Geometry.Parse(
        "M262,178 H187 V206 H257 L234,239 M218,249 L240,277 294,203 " +
        "M284,178 H336 V188 L299,241 254,304 H325 V333 M206,279 L175,322 V325 H204 L228,292 M224,325 H306"));
    private static readonly Lazy<Particle[]> Particles = new(CreateParticles);
    private static readonly Point[] Pads =
    [
        new(262,178), new(187,178), new(187,206), new(294,203),
        new(299,241), new(206,279), new(325,304), new(325,333)
    ];
    private static readonly Point Center = new(256, 256);
    private const double Radius = 155;
    private readonly DispatcherTimer _timer = new(DispatcherPriority.Background)
    {
        Interval = TimeSpan.FromMilliseconds(33)
    };
    private readonly Stopwatch _clock = new();
    private DrawingGroup? _wave;
    private Window? _window;

    static StartupSplash() => Circuit.Freeze();

    public StartupSplash()
    {
        InitializeComponent();
        _timer.Tick += (_, _) => InvalidateVisual();
        IsVisibleChanged += (_, _) => UpdateActivity();
        Unloaded += (_, _) => Stop();
    }

    private void Stop()
    {
        _timer.Stop();
        _clock.Stop();
        SystemParameters.StaticPropertyChanged -= OnSettingsChanged;
        if (_window is not null)
            _window.StateChanged -= OnWindowStateChanged;
        _window = null;
        _wave = null;
    }

    private void OnSettingsChanged(object? sender, PropertyChangedEventArgs args) => UpdateActivity();
    private void OnWindowStateChanged(object? sender, EventArgs args) => UpdateActivity();

    private void UpdateActivity()
    {
        Stop();
        if (!IsVisible)
            return;

        _window = Window.GetWindow(this);
        if (_window is not null)
            _window.StateChanged += OnWindowStateChanged;
        SystemParameters.StaticPropertyChanged += OnSettingsChanged;
        bool contrast = SystemParameters.HighContrast;
        Foreground = contrast ? SystemColors.WindowTextBrush : Brushes.AliceBlue;
        Accent.Foreground = contrast ? Foreground : Brushes.DeepSkyBlue;
        if (!contrast && SystemParameters.ClientAreaAnimation && _window?.WindowState != WindowState.Minimized)
        {
            _clock.Start();
            _timer.Start();
        }
        InvalidateVisual();
    }

    protected override void OnRender(DrawingContext dc)
    {
        base.OnRender(dc);
        bool contrast = SystemParameters.HighContrast;
        double time = _clock.IsRunning ? _clock.Elapsed.TotalSeconds : 2;
        dc.DrawRectangle(contrast ? SystemColors.WindowBrush : (Brush)Resources["Sky"], null, new Rect(RenderSize));
        dc.PushTransform(new TranslateTransform(ActualWidth / 2, ActualHeight / 2 - 60));
        if (!contrast)
        {
            _wave ??= CreateWave();
            dc.PushTransform(new ScaleTransform(ActualWidth / 1280, 1));
            dc.PushTransform(new TranslateTransform(0, 9 * Math.Sin(time * 1.6)));
            dc.DrawDrawing(_wave);
            dc.Pop();
            dc.Pop();
        }

        dc.PushTransform(new ScaleTransform(.57, .57));
        dc.PushTransform(new TranslateTransform(-256, -256));
        if (!contrast && time < .92)
            DrawParticles(dc, time);

        dc.PushOpacity(.2 + .8 * Ease(time / .67));
        if (!contrast)
        {
            dc.PushOpacity(.08);
            DrawMark(dc, Brushes.DeepSkyBlue, 22);
            DrawMark(dc, Brushes.DeepSkyBlue, 10);
            dc.Pop();
        }
        DrawMark(dc, contrast ? Foreground : (Brush)Resources["Circuit"]);
        dc.Pop();
        if (_clock.IsRunning)
        {
            if (time is > .5 and < 1.5)
            {
                double x = 256 + (time - 1) * 520;
                var sweep = new LinearGradientBrush(Colors.Transparent, Colors.Transparent, 0)
                {
                    MappingMode = BrushMappingMode.Absolute,
                    StartPoint = new Point(x - 60, 256),
                    EndPoint = new Point(x + 60, 221)
                };
                sweep.GradientStops.Add(new GradientStop(Colors.White, .5));
                DrawMark(dc, sweep);
            }
            double angle = -2.7 + Math.Max(0, time - .3) * 2.8;
            var pulse = Center + new Vector(Math.Cos(angle), Math.Sin(angle)) * Radius;
            dc.PushOpacity(Ease((time - .2) / .42));
            dc.DrawEllipse((Brush)Resources["Halo"], null, pulse, 52, 52);
            dc.DrawEllipse(Brushes.White, null, pulse, 6, 6);
            dc.Pop();
        }
        dc.Pop();
        dc.Pop();
        dc.Pop();
    }

    private static void DrawMark(DrawingContext dc, Brush brush, double spread = 0)
    {
        dc.DrawEllipse(null, new Pen(brush, 7 + spread), Center, Radius, Radius);
        dc.DrawGeometry(null, new Pen(brush, 10 + spread) { LineJoin = PenLineJoin.Round }, Circuit);
        foreach (var pad in Pads)
            dc.DrawEllipse(brush, null, pad, 10, 10);
    }

    private static double Ease(double value)
    {
        double t = Math.Clamp(value, 0, 1);
        return t * t * (3 - 2 * t);
    }

    private static Particle[] CreateParticles()
    {
        var random = new Random(339);
        var particles = new Particle[128];
        for (int i = 0; i < particles.Length; i++)
        {
            double fraction = (double)i / particles.Length;
            double angle = Math.Tau * fraction;
            var target = Center + new Vector(Math.Cos(angle), Math.Sin(angle)) * Radius;
            Circuit.GetPointAtFractionLength(fraction, out var contact, out _);
            particles[i] = new Particle(target, contact, angle, .31 * random.NextDouble(),
                140 + random.NextDouble() * 450, random.NextDouble() * 2 + .3);
        }
        return particles;
    }

    private static void DrawParticles(DrawingContext dc, double time)
    {
        dc.PushOpacity(.8 * (1 - Ease((time - .59) / .33)));
        foreach (var particle in Particles.Value)
        {
            double remaining = 1 - Ease((time - particle.Delay) / .56);
            double angle = particle.Angle + remaining * particle.Twist;
            var offset = new Vector(Math.Cos(angle), Math.Sin(angle)) * (particle.Distance * remaining);
            DrawDot(particle.Ring + offset, Brushes.LightCyan);
            DrawDot(particle.Contact + offset, Brushes.DeepSkyBlue);
        }
        dc.Pop();

        void DrawDot(Point point, Brush brush)
        {
            // Fade out the area behind the wordmark and status text.
            double radius = 3 * Ease((Center.Y + 215 - point.Y) / 55);
            if (radius > 0)
                dc.DrawEllipse(brush, null, point, radius, radius);
        }
    }

    private static DrawingGroup CreateWave()
    {
        var wave = new DrawingGroup();
        using (var dc = wave.Open())
        {
            for (int row = 0; row < 18; row++)
            {
                double k = row / 17d;
                var brush = new SolidColorBrush(Color.FromArgb((byte)(24 + 70 * k), 39, 154, 255));
                for (int x = -640; x <= 640; x += 8)
                {
                    double r = (0.7 + k * .5) * Ease((Math.Abs(x) - 85) / 160d);
                    if (r == 0) continue;
                    double y = Math.Sin(x * .008 + 1.6 * k) * (35 + 42 * k)
                        + Math.Sin(x * .013 - k * 3) * 26 + (k - .5) * 100;
                    dc.DrawEllipse(brush, null, new Point(x, y), r, r);
                }
            }
        }
        wave.Freeze();
        return wave;
    }
}
