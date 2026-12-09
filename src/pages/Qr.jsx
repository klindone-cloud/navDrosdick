// Printable QR card for the booth (Goal 2). Print from a laptop: Ctrl+P.
//   big code    joins the Pi's Wi-Fi (iPhone Camera app -> "Join network");
//               with the captive portal on, directions open by themselves
//   small code  for phones already on navDrosdick: opens directions
export default function Qr() {
    const box = { textAlign: "center", fontFamily: "-apple-system, Segoe UI, sans-serif", color: "#0f172a" };
    return (
        <main style={{ ...box, padding: 24, maxWidth: 520, margin: "0 auto" }}>
            <h1 style={{ margin: "0 0 4px" }}>Navigating Drosdick</h1>
            <p style={{ margin: "0 0 16px", fontSize: 18 }}>Scan with your iPhone camera to get walking directions</p>
            <img src="/qr/wifi-join.svg" alt="QR code: join the navDrosdick Wi-Fi" style={{ width: 320, height: 320 }} />
            <p style={{ fontSize: 16, margin: "8px 0 24px" }}>
                Tap <b>Join "navDrosdick"</b>. Directions open by themselves.<br />
                Didn't open? Go to <b>Settings › Wi-Fi</b>, or open <b>10.42.0.1/go</b> in Safari.
            </p>
            <div style={{ display: "flex", alignItems: "center", gap: 16, justifyContent: "center", borderTop: "1px solid #cbd5e1", paddingTop: 16 }}>
                <img src="/qr/open-app.svg" alt="QR code: open directions" style={{ width: 120, height: 120 }} />
                <p style={{ textAlign: "left", margin: 0 }}>Already on <b>navDrosdick</b>?<br />Scan this to open directions.<br />
                    <small>Wi-Fi: navDrosdick · password: drosdick</small></p>
            </div>
        </main>
    );
}
