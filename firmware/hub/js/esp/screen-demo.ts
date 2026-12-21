/**
 * Demo devices for the board's own screen (its sheet's "Show demo data"): re-exported from `@rapthooker/shared` so the
 * ESP32 screen and the web app's demo mode show the same simulated devices (pills, Fermentation Chamber, thermometer
 * and Laser Level). Only shown on screen: nothing is recorded, saved or sent anywhere.
 */
export { demoDevices, demoHistory, type DemoDevice } from '@rapthooker/shared';
