import NavCard from "../components/NavCard";
import Hero from "../components/Hero";
import NavBar from "../components/NavBar";
import ImageCarousel from "../components/ImageCarousel";
import {Link} from "react-router-dom";

function Home() {
    return (
        <main className="home">
            <NavBar/>
            <Hero title="Navigating Drosdick Hall" description="Explore Villanova University's home for the College of Engineering." image="/images/learningCommons.jpg" />
            <br />
            <section className="home-quick-links" aria-label="Quick links">
                <article className="home-quick-link">
                    <a
                        href="https://villanova.emscloudservice.com/web/"
                        className="home-quick-link-button"
                        target="_blank"
                        rel="noreferrer"
                    >
                        Venue VU
                    </a>
                    <p>Book a classroom or study space</p>
                </article>

                <article className="home-quick-link">
                    <a
                        href="https://www.villanova.edu/university/engineering/about-us/faculty-staff-directory.html"
                        className="home-quick-link-button"
                        target="_blank"
                        rel="noreferrer"
                    >
                        Faculty and Staff Directory
                    </a>
                    <p>Find contact information for faculty and staff</p>
                </article>
            </section>
            <ImageCarousel/>
        </main>

    );
}

export default Home;