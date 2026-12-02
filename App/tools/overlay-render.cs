// overlay-render: draws the SmartTV overlay graphics (rounded panels with shadows,
// images with rounded corners, progress bars, labels, icons, text) into a transparent
// PNG. Reads a JSON description from stdin and writes the PNG to the given path.
//
//   overlay-render.exe <output.png>   < description.json
//
// { "w":1920, "h":1080, "items":[ { "t":"rect", ... }, ... ] }
// Colors: "#AARRGGBB" or "#RRGGBB".
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Web.Script.Serialization;

static class OverlayRender
{
    static Color Col(object o, Color def)
    {
        string s = o as string;
        if (string.IsNullOrEmpty(s)) return def;
        s = s.TrimStart('#');
        if (s.Length == 6) s = "FF" + s;
        return Color.FromArgb(Convert.ToInt32(s, 16));
    }
    static float F(Dictionary<string, object> d, string k, float def = 0)
    {
        object v; if (!d.TryGetValue(k, out v) || v == null) return def;
        return Convert.ToSingle(v, System.Globalization.CultureInfo.InvariantCulture);
    }
    static string S(Dictionary<string, object> d, string k, string def = null)
    {
        object v; return d.TryGetValue(k, out v) && v != null ? v.ToString() : def;
    }

    static GraphicsPath Round(RectangleF r, float rad)
    {
        var p = new GraphicsPath();
        rad = Math.Max(0, Math.Min(rad, Math.Min(r.Width, r.Height) / 2));
        if (rad < 0.5f) { p.AddRectangle(r); return p; }
        float d = rad * 2;
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    // soft shadow: many outlines, each wider and more transparent
    static void Shadow(Graphics g, RectangleF r, float rad, float size, Color c, float dy)
    {
        if (size <= 0) return;
        int steps = (int)Math.Max(4, size / 2);
        for (int i = steps; i >= 1; i--)
        {
            float k = (float)i / steps, grow = size * k;
            var rr = new RectangleF(r.X - grow, r.Y - grow + dy, r.Width + grow * 2, r.Height + grow * 2);
            int a = (int)(c.A * (1 - k) * (1 - k) / steps * 3);
            using (var p = Round(rr, rad + grow))
            using (var b = new SolidBrush(Color.FromArgb(Math.Min(255, a), c))) g.FillPath(b, p);
        }
    }

    static void RenderSpec(Dictionary<string, object> spec, string outPath)
    {
        int W = (int)F(spec, "w", 1920), H = (int)F(spec, "h", 1080);
        using (var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb))
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.AntiAlias;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.Clear(Color.Transparent);
            foreach (object o in (ArrayList)spec["items"]) Draw(g, (Dictionary<string, object>)o);
            bmp.Save(outPath, ImageFormat.Png);
        }
    }

    // Usage:  overlay-render.exe <out.png>  < spec.json      (one image)
    //         overlay-render.exe --server                   (stays running: one JSON line per image,
    //                                                         with "out"; replies "ok" or "err ...")
    static int Main(string[] args)
    {
        // UTF-8 (the Windows console would use the OEM code page and break accented letters)
        var rd = new StreamReader(Console.OpenStandardInput(), new System.Text.UTF8Encoding(false));
        var ser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        if (args.Length > 0 && args[0] == "--server")
        {
            var w = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
            string line;
            while ((line = rd.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                try { var spec = ser.Deserialize<Dictionary<string, object>>(line); RenderSpec(spec, S(spec, "out")); w.WriteLine("ok"); }
                catch (Exception e) { w.WriteLine("err " + e.Message.Replace('\n', ' ')); }
            }
            return 0;
        }
        try { RenderSpec(ser.Deserialize<Dictionary<string, object>>(rd.ReadToEnd()), args[0]); return 0; }
        catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
    }

    static void Draw(Graphics g, Dictionary<string, object> d)
    {
        string t = S(d, "t");
        var r = new RectangleF(F(d, "x"), F(d, "y"), F(d, "w"), F(d, "h"));
        float rad = F(d, "r");
        switch (t)
        {
            case "rect":
                {
                    Shadow(g, r, rad, F(d, "shadow"), Col(S(d, "shadowColor"), Color.FromArgb(150, 0, 0, 0)), F(d, "shadowY", 8));
                    using (var p = Round(r, rad))
                    {
                        if (S(d, "to") != null)
                        {
                            using (var b = new LinearGradientBrush(new RectangleF(r.X - 1, r.Y - 1, r.Width + 2, r.Height + 2), Col(S(d, "fill"), Color.Black), Col(S(d, "to"), Color.Black), F(d, "angle", 0)))
                                g.FillPath(b, p);
                        }
                        else using (var b = new SolidBrush(Col(S(d, "fill"), Color.FromArgb(180, 15, 16, 22)))) g.FillPath(b, p);
                        if (S(d, "stroke") != null) using (var pen = new Pen(Col(S(d, "stroke"), Color.Transparent), F(d, "strokeW", 2))) g.DrawPath(pen, p);
                    }
                    break;
                }
            case "image":
                {
                    string file = S(d, "path");
                    if (file == null || !File.Exists(file)) break;
                    Shadow(g, r, rad, F(d, "shadow"), Color.FromArgb(170, 0, 0, 0), F(d, "shadowY", 10));
                    using (var img = Image.FromFile(file))
                    using (var p = Round(r, rad))
                    {
                        // fill the box cropping the excess (like object-fit: cover)
                        float s = Math.Max(r.Width / img.Width, r.Height / img.Height);
                        float iw = img.Width * s, ih = img.Height * s;
                        var state = g.Save();
                        g.SetClip(p);
                        g.DrawImage(img, r.X + (r.Width - iw) / 2, r.Y + (r.Height - ih) / 2, iw, ih);
                        g.Restore(state);
                        if (S(d, "stroke") != null) using (var pen = new Pen(Col(S(d, "stroke"), Color.Transparent), F(d, "strokeW", 2))) g.DrawPath(pen, p);
                    }
                    break;
                }
            case "bar":   // progress bar: track, gradient fill, knob
                {
                    float v = Math.Max(0, Math.Min(1, F(d, "value")));
                    using (var p = Round(r, r.Height / 2)) using (var b = new SolidBrush(Col(S(d, "track"), Color.FromArgb(70, 255, 255, 255)))) g.FillPath(b, p);
                    float fw = Math.Max(r.Height, r.Width * v);
                    var fr = new RectangleF(r.X, r.Y, fw, r.Height);
                    using (var p = Round(fr, r.Height / 2))
                    using (var b = new LinearGradientBrush(new RectangleF(fr.X - 1, fr.Y, fr.Width + 2, fr.Height), Col(S(d, "from"), Color.White), Col(S(d, "to"), Color.White), 0f))
                        g.FillPath(b, p);
                    // skipped segments (SponsorBlock): "marks":[[from,to],...] as fractions of the bar
                    if (d.ContainsKey("marks") && d["marks"] is ArrayList)
                        using (var b = new SolidBrush(Col(S(d, "markColor"), Color.FromArgb(230, 0, 212, 0))))
                            foreach (object m in (ArrayList)d["marks"])
                            {
                                var a = m as ArrayList; if (a == null || a.Count < 2) continue;
                                float a0 = Math.Max(0, Math.Min(1, Convert.ToSingle(a[0]))), a1 = Math.Max(0, Math.Min(1, Convert.ToSingle(a[1])));
                                if (a1 > a0) g.FillRectangle(b, r.X + r.Width * a0, r.Y, Math.Max(2, r.Width * (a1 - a0)), r.Height);
                            }
                    // chapters: "ticks":[fraction,...] -> small gaps in the bar
                    if (d.ContainsKey("ticks") && d["ticks"] is ArrayList)
                        using (var b = new SolidBrush(Col(S(d, "tickColor"), Color.FromArgb(235, 16, 18, 30))))
                            foreach (object o in (ArrayList)d["ticks"])
                            {
                                float f = Convert.ToSingle(o);
                                if (f > 0.002f && f < 0.998f) g.FillRectangle(b, r.X + r.Width * f - 2, r.Y - 1, 4, r.Height + 2);
                            }
                    float knob = F(d, "knob", 0);
                    if (knob > 0)
                    {
                        float cx = r.X + fw, cy = r.Y + r.Height / 2;
                        using (var b = new SolidBrush(Color.FromArgb(70, Col(S(d, "to"), Color.White)))) g.FillEllipse(b, cx - knob, cy - knob, knob * 2, knob * 2);
                        using (var b = new SolidBrush(Color.White)) g.FillEllipse(b, cx - knob * 0.6f, cy - knob * 0.6f, knob * 1.2f, knob * 1.2f);
                    }
                    break;
                }
            case "circle":
                {
                    float cx = F(d, "cx"), cy = F(d, "cy"), rr = F(d, "rad");
                    var cr = new RectangleF(cx - rr, cy - rr, rr * 2, rr * 2);
                    Shadow(g, cr, rr, F(d, "shadow"), Color.FromArgb(150, 0, 0, 0), F(d, "shadowY", 6));
                    using (var b = new SolidBrush(Col(S(d, "fill"), Color.White))) g.FillEllipse(b, cr);
                    if (S(d, "stroke") != null) using (var pen = new Pen(Col(S(d, "stroke"), Color.Transparent), F(d, "strokeW", 2))) g.DrawEllipse(pen, cr);
                    break;
                }
            case "pause":
            case "play":
                {
                    float cx = F(d, "cx"), cy = F(d, "cy"), s = F(d, "size", 60);
                    using (var b = new SolidBrush(Col(S(d, "color"), Color.White)))
                    {
                        if (t == "pause")
                        {
                            float bw = s * 0.3f, gap = s * 0.22f, bh = s;
                            using (var p1 = Round(new RectangleF(cx - gap / 2 - bw, cy - bh / 2, bw, bh), bw * 0.35f)) g.FillPath(b, p1);
                            using (var p2 = Round(new RectangleF(cx + gap / 2, cy - bh / 2, bw, bh), bw * 0.35f)) g.FillPath(b, p2);
                        }
                        else
                        {
                            var p = new GraphicsPath();
                            p.AddPolygon(new[] { new PointF(cx - s * 0.36f, cy - s * 0.5f), new PointF(cx - s * 0.36f, cy + s * 0.5f), new PointF(cx + s * 0.5f, cy) });
                            g.FillPath(b, p);
                        }
                    }
                    break;
                }
            case "text":
                {
                    string text = S(d, "text", "");
                    if (text.Length == 0) break;
                    string fam = S(d, "font", "Segoe UI");
                    FontStyle st = S(d, "bold") == "True" || S(d, "bold") == "true" ? FontStyle.Bold : FontStyle.Regular;
                    using (var font = new Font(fam, F(d, "size", 32), st, GraphicsUnit.Pixel))
                    using (var b = new SolidBrush(Col(S(d, "color"), Color.White)))
                    using (var sf = new StringFormat(StringFormatFlags.LineLimit))
                    {
                        sf.Trimming = StringTrimming.EllipsisWord;
                        string al = S(d, "align", "left");
                        sf.Alignment = al == "center" ? StringAlignment.Center : al == "right" ? StringAlignment.Far : StringAlignment.Near;
                        int lines = (int)F(d, "lines", 1);
                        if (lines == 1) sf.FormatFlags |= StringFormatFlags.NoWrap;
                        float lh = font.GetHeight(g);
                        var tr = new RectangleF(r.X, r.Y, r.Width > 0 ? r.Width : 4000, lh * lines + 2);
                        if (S(d, "shadow") != null)
                            using (var sb = new SolidBrush(Color.FromArgb(120, 0, 0, 0))) g.DrawString(text, font, sb, new RectangleF(tr.X + 2, tr.Y + 3, tr.Width, tr.Height), sf);
                        g.DrawString(text, font, b, tr, sf);
                    }
                    break;
                }
            case "pill":  // rounded label with centered text (automatic width)
                {
                    string text = S(d, "text", "");
                    using (var font = new Font(S(d, "font", "Segoe UI Semibold"), F(d, "size", 24), FontStyle.Regular, GraphicsUnit.Pixel))
                    {
                        SizeF sz = g.MeasureString(text, font);
                        float padX = F(d, "padX", 18), h = F(d, "h", sz.Height + 10);
                        float w = sz.Width + padX * 2;
                        float x = S(d, "align") == "right" ? r.X - w : r.X;
                        var pr = new RectangleF(x, r.Y, w, h);
                        using (var p = Round(pr, h / 2)) using (var b = new SolidBrush(Col(S(d, "fill"), Color.White))) g.FillPath(b, p);
                        using (var b = new SolidBrush(Col(S(d, "color"), Color.White)))
                        using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                            g.DrawString(text, font, b, pr, sf);
                    }
                    break;
                }
        }
    }
}
