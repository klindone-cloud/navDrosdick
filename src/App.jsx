import { BrowserRouter, Routes, Route } from "react-router-dom";

import Home from "./pages/Home";
import Directory from "./pages/Directory";
import Guide from "./pages/Guide";
import Maps from "./pages/Maps";
import LightTest from "./pages/LightTest";
import Live from "./pages/Live";
import Setup from "./pages/Setup";
import Checklist from "./pages/Demo";
import NavDemo from "./pages/NavDemo";
import BleTest from "./pages/BleTest";
import Go from "./pages/Go";
import Test from "./pages/Test";
import Qr from "./pages/Qr";

import "./css/style.css";

function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/directory" element={<Directory />} />
                <Route path="/guide" element={<Guide />} />
                <Route path="/maps" element={<Maps />} />
                <Route path="/lights" element={<LightTest />} />
                <Route path="/live" element={<Live />} />
                <Route path="/setup" element={<Setup />} />
                <Route path="/demo" element={<NavDemo />} />
                <Route path="/checklist" element={<Checklist />} />
                <Route path="/bletest" element={<BleTest />} />
                <Route path="/go" element={<Go />} />
                <Route path="/test" element={<Test />} />
                <Route path="/qr" element={<Qr />} />
            </Routes>
        </BrowserRouter>
    );
}

export default App;