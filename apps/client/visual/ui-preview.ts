import { mount } from "svelte";
import UiHarness from "./UiHarness.svelte";
import "../src/styles.css";
import "../src/message-content.css";
import "../src/media.css";
import "../src/sidebars.css";
import "../src/interactions.css";
import "../src/appearance.css";

mount(UiHarness, { target: document.getElementById("app")! });
