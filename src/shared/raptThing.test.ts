import { describe, expect, it, vi } from 'vitest';
import {
  aes128Block,
  decryptRaptB1,
  encodeRaptB1,
  extractRaptThings,
  matchRaptThings,
  RAPT_THING_BOOKMARKLET,
  RAPT_THING_CONSOLE_SNIPPET,
  whyNoRaptThing,
  raptB1EmbeddedMac,
  sha256Bytes,
  utf8Bytes,
} from './raptThing.js';
import { raptControllerKindFrom } from './devices.js';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => new Uint8Array(s.match(/../g)!.map((b) => parseInt(b, 16)));

describe('raptThing', () => {
  it('matches NIST FIPS-180-4 SHA-256 and FIPS-197 AES-128 test vectors', () => {
    expect(hex(sha256Bytes(utf8Bytes('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256Bytes(utf8Bytes('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    // 56-byte message: crosses the two-block padding boundary.
    expect(hex(sha256Bytes(utf8Bytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );

    // FIPS-197 Appendix B AES-128 single-block known-answer vector.
    const key = unhex('2b7e151628aed2a6abf7158809cf4f3c');
    const block = unhex('3243f6a8885a308d313198a2e0370734');
    expect(hex(aes128Block(key, block))).toBe('3925841d02dc09fbdc118597196a0b32');
  });

  it('decrypts RAPT B1 adverts and checks controller temperatures', () => {
    // Independently generated synthetic vector ("synthetic-controller-owner" -> "0c8000" = 20.0 °C).
    expect(decryptRaptB1('5054b101020304050601234567773d7441b596', 'synthetic-controller-owner')).toEqual({
      embeddedMac: '01:02:03:04:05:06',
      plaintextHex: '306338303030',
      plaintextAscii: '0c8000',
      validControllerFormat: true,
      temperatureC: 20,
      validHexFormat: true,
      gasTemperatureC: 20,
      pressureKpa: 0,
    });

    const thing = 'TempController-11111111-2222-4333-8444-555555555555';
    const b1 = encodeRaptB1('e0e2e696b610', 'ef1f5c43', '03f000', thing);
    expect(raptB1EmbeddedMac(b1)).toBe('E0:E2:E6:96:B6:10');
    expect(decryptRaptB1(b1, thing)).toEqual({
      embeddedMac: 'E0:E2:E6:96:B6:10',
      plaintextHex: '303366303030',
      plaintextAscii: '03f000',
      validControllerFormat: true,
      temperatureC: 6.3,
      validHexFormat: true,
      gasTemperatureC: 6.3,
      pressureKpa: 0,
    });

    const invalidSensor = encodeRaptB1('e0e2e696b610', '0a482500', 'fff000', thing);
    expect(decryptRaptB1(invalidSensor, thing)).toMatchObject({
      validControllerFormat: true,
      temperatureC: null,
    });

    const wrong = decryptRaptB1(b1, 'TempController-99999999-2222-4333-8444-555555555555');
    expect(wrong?.validControllerFormat).toBe(false);
    expect(wrong?.validHexFormat).toBe(false);
    expect(wrong?.temperatureC).toBeNull();
    expect(decryptRaptB1('5054020001', thing)).toBeNull();
  });

  it("decodes a RAPT Pressure Controller's gas temperature and pressure (psi × 10) from its B1 adverts", () => {
    // Plaintexts from the recording in issue #61 (regulator mode, target 33 psi), encrypted with a made-up thingName.
    const thing = 'SpundingValve-11111111-2222-4333-8444-555555555555';
    const advert = (plain: string) => encodeRaptB1('68ee8f123484', 'f3d5ffca', plain, thing);
    expect(decryptRaptB1(advert('119143'), thing)).toMatchObject({
      embeddedMac: '68:EE:8F:12:34:84',
      validHexFormat: true,
      validControllerFormat: false,
      temperatureC: null,
      gasTemperatureC: 28.1,
      pressureKpa: 222.701,
    });
    // Just topped up by the regulator: 33.7 psi.
    expect(decryptRaptB1(advert('10a151'), thing)).toMatchObject({ gasTemperatureC: 26.6, pressureKpa: 232.353 });
    // Nothing above 150 psi or 120 °C is taken as a reading (how it sends a vacuum or frost hasn't been seen).
    expect(decryptRaptB1(advert('0e7fff'), thing)).toMatchObject({ validHexFormat: true, gasTemperatureC: 23.1, pressureKpa: null });
    expect(decryptRaptB1(advert('fff143'), thing)).toMatchObject({ gasTemperatureC: null, pressureKpa: 222.701 });
    expect(decryptRaptB1(advert('119143'), 'SpundingValve-99999999-2222-4333-8444-555555555555')?.validHexFormat).toBe(false);

    // A bare thingName verifies against what was recorded, and says what it read.
    const [match] = matchRaptThings(
      [{ thingName: thing, name: null, mac: null, deviceType: null }],
      [{ address: '68:EE:8F:12:34:86', manufacturer: { '0x4152': advert('119143') } }],
    );
    expect(match).toMatchObject({ verified: true, matchedAddress: '68:EE:8F:12:34:86', temperatureC: 28.1, pressureKpa: 222.701 });

    expect(raptControllerKindFrom(thing, null)).toBe('pressure-controller');
    expect(raptControllerKindFrom('anything', 'SpundingValve')).toBe('pressure-controller');
  });

  it('extracts thingNames from escaped Next.js chunks, split HTML, JSON and bare text', () => {
    const ctlThing = 'TempController-11111111-2222-4333-8444-555555555555';
    const pillThing = 'PillHydrometer-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    // Truncated escaped Next.js chunk like brew.rapt.io's page source, plus an earlier notification for another device.
    const nextChunk =
      'self.__next_f.push([1,"5:{\\"notifications\\":[{\\"thingName\\":\\"' +
      pillThing +
      '\\"}]}\\n"])' +
      'self.__next_f.push([1,"7:[false,{\\"detail\\":{\\"macAddress\\":\\"e0-e2-e6-96-b6-10_HASH02FC89B2\\",\\"name\\":\\"AW-TempController\\",\\"firmwareVersion\\":\\"2.0.1\\",\\"thingName\\":\\"' +
      ctlThing +
      '\\",\\"controlDeviceMacAddress\\":\\"c4-5b-be-b2-be-08\\",\\"controlDeviceType\\":\\"PillHydrometer\\",\\"deviceType\\":\\"TempController\\"}}"])';
    expect(extractRaptThings(nextChunk)).toEqual([
      {
        thingName: ctlThing,
        name: 'AW-TempController',
        mac: 'E0:E2:E6:96:B6:10',
        deviceType: 'TempController',
        controlDeviceMac: 'C4:5B:BE:B2:BE:08',
        controlDeviceType: 'PillHydrometer',
      },
      { thingName: pillThing, name: null, mac: null, deviceType: null, controlDeviceMac: null, controlDeviceType: null },
    ]);

    // Split right across thingName in two consecutive __next_f.push script tags.
    const htmlSplit =
      '<!doctype html><script>self.__next_f.push([1,"{\\"detail\\":{\\"name\\":\\"Fridge\\",\\"thingName\\":\\"TempCon"])</script>' +
      '<script>self.__next_f.push([1,"troller-11111111-2222-4333-8444-555555555555\\"}}"])</script>';
    expect(extractRaptThings(htmlSplit)).toEqual([
      { thingName: ctlThing, name: 'Fridge', mac: null, deviceType: null, controlDeviceMac: null, controlDeviceType: null },
    ]);

    // Truncated paste without closing quotes/brackets on the outer push call.
    const truncated = 'self.__next_f.push([1,"{\\"name\\":\\"Fridge\\",\\"thingName\\":\\"' + ctlThing + '\\",\\"rssi\\":null';
    expect(extractRaptThings(truncated)[0]?.thingName).toBe(ctlThing);

    // Network GraphQL JSON with snake_case fields.
    expect(
      extractRaptThings(JSON.stringify({ data: { twin: { thing_name: ctlThing, mac_address: 'e0:e2:e6:96:b6:10', name: 'Chamber' } } })),
    ).toEqual([
      {
        thingName: ctlThing,
        name: 'Chamber',
        mac: 'E0:E2:E6:96:B6:10',
        deviceType: null,
        controlDeviceMac: null,
        controlDeviceType: null,
      },
    ]);

    // Bare thingName (with or without quotes).
    expect(extractRaptThings(`  "${ctlThing}"  `)).toEqual([
      { thingName: ctlThing, name: null, mac: null, deviceType: null, controlDeviceMac: null, controlDeviceType: null },
    ]);

    expect(raptControllerKindFrom(ctlThing, 'TempController')).toBe('temp-controller');
    expect(raptControllerKindFrom('FermentationChamber-11111111-2222-4333-8444-555555555555', null)).toBe('ferm-chamber');
    expect(raptControllerKindFrom('FermChamber-abc', 'Fermentation Chamber')).toBe('ferm-chamber');
    expect(raptControllerKindFrom(pillThing, 'PillHydrometer')).toBeNull();

    // Non-matching inputs return empty rather than false positives.
    expect(extractRaptThings('')).toEqual([]);
    expect(extractRaptThings('<html><body><h1>Sign in to RAPT</h1></body></html>')).toEqual([]);
    expect(extractRaptThings('https://brew.rapt.io/devices')).toEqual([]);
    expect(extractRaptThings('E0:E2:E6:96:B6:12')).toEqual([]);
  });

  it('says why a page has no thingName: old firmware, not moved over yet, or a list of devices', () => {
    const page = (json: string) => `<script>self.__next_f.push([1,${JSON.stringify(json)}])</script>`;
    const detail = (firmware: string) =>
      page(
        `7:[false,{"deferredTabs":true,"detail":{"macAddress":"e0-e2-e6-96-b6-10_HASH1","name":"Fridge","firmwareVersion":"${firmware}","thingName":null,"rssi":-49,"deviceType":"TemperatureController"}}]\n`,
      );
    for (const [firmware, outdated] of [
      ['1.5.0', true],
      ['20250319_055542_b3788ba', true],
      ['2.0.4', false],
    ] as const) {
      expect(extractRaptThings(detail(firmware))).toEqual([]);
      expect(whyNoRaptThing(detail(firmware))).toEqual({ reason: 'none-yet', name: 'Fridge', firmware, outdated });
    }

    // One in a notification on that page is another device's, not this one's.
    const pillThing = 'PillHydrometer-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(extractRaptThings(page(`5:{"notifications":[{"thingName":"${pillThing}"}]}\n`) + detail('1.5.0'))).toEqual([]);

    // The dashboard: only the devices that need a thingName, by the name they have there.
    const dashboard =
      page(
        '2d:[["$","$L3a",null,{"href":"/devices/pill/c4-5b-be-b2-be-08_HASH2","aria-label":"Red Pill","className":"x"}],' +
          '["$","$L3a",null,{"href":"/devices/temperature-controller/e0-e2-e6-96-b6-10_HASH1","aria-label":"Fridge","className":"x"}]]\n',
      ) + '<a aria-label="Fridge" class="x" href="/devices/temperature-controller/e0-e2-e6-96-b6-10_HASH1"></a>';
    expect(extractRaptThings(dashboard)).toEqual([]);
    expect(whyNoRaptThing(dashboard)).toEqual({
      reason: 'device-list',
      devices: [{ name: 'Fridge', url: 'https://brew.rapt.io/devices/temperature-controller/e0-e2-e6-96-b6-10_HASH1' }],
    });

    expect(whyNoRaptThing('<html><body><h1>Sign in to RAPT</h1></body></html>')).toBeNull();
  });

  it('matches extracted thingNames against recorded PT B1 devices and decodes their temperature', () => {
    const ctlThing = 'TempController-11111111-2222-4333-8444-555555555555';
    const pillThing = 'PillHydrometer-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const b1 = encodeRaptB1('e0e2e696b610', 'b914647c', '0c8000', ctlThing);

    const candidates = [
      { thingName: pillThing, name: 'My Pill', mac: 'C4:5B:BE:B2:BE:08', deviceType: 'PillHydrometer' },
      { thingName: ctlThing, name: 'AW-TempController', mac: 'E0:E2:E6:96:B6:10', deviceType: 'TempController' },
    ];
    const matched = matchRaptThings(candidates, [{ address: 'E0:E2:E6:96:B6:12', manufacturer: { '0x4152': b1 } }]);
    expect(matched).toEqual([
      {
        thingName: ctlThing,
        name: 'AW-TempController',
        mac: 'E0:E2:E6:96:B6:10',
        deviceType: 'TempController',
        matchedAddress: 'E0:E2:E6:96:B6:12',
        temperatureC: 20,
        pressureKpa: null,
        verified: true,
      },
      {
        thingName: pillThing,
        name: 'My Pill',
        mac: 'C4:5B:BE:B2:BE:08',
        deviceType: 'PillHydrometer',
        matchedAddress: null,
        temperatureC: null,
        pressureKpa: null,
        verified: false,
      },
    ]);
  });

  it('runs the console snippet and bookmarklet cleanly against escaped brew.rapt.io HTML', async () => {
    const ctlThing = 'TempController-11111111-2222-4333-8444-555555555555';
    const html =
      '<script>self.__next_f.push([1,"{\\"detail\\":{\\"macAddress\\":\\"e0-e2-e6-96-b6-10_HASH1\\",\\"name\\":\\"Fridge\\",\\"thingName\\":\\"' +
      ctlThing +
      '\\"}}"])</script>';

    const fetchStub = vi.fn(async () => ({ text: async () => html }));
    const tableStub = vi.fn();
    const promptStub = vi.fn();
    const alertStub = vi.fn();

    const runSnippet = new Function('fetch', 'location', 'console', `return (${RAPT_THING_CONSOLE_SNIPPET});`) as (
      f: typeof fetchStub,
      loc: { href: string },
      con: { table: typeof tableStub },
    ) => Promise<void>;
    await runSnippet(fetchStub, { href: 'https://brew.rapt.io/devices/1' }, { table: tableStub });
    expect(tableStub).toHaveBeenCalledWith([{ name: 'Fridge', mac: 'e0-e2-e6-96-b6-10', thingName: ctlThing }]);

    const bookmarkletBody = RAPT_THING_BOOKMARKLET.replace(/^javascript:void\s+/, '');
    const runBookmarklet = new Function('fetch', 'location', 'prompt', 'alert', `return (${bookmarkletBody});`) as (
      f: typeof fetchStub,
      loc: { href: string },
      p: typeof promptStub,
      a: typeof alertStub,
    ) => Promise<void>;
    await runBookmarklet(fetchStub, { href: 'https://brew.rapt.io/devices/1' }, promptStub, alertStub);
    expect(promptStub).toHaveBeenCalledWith('Fridge — Copy thingName:', ctlThing);
    expect(alertStub).not.toHaveBeenCalled();

    // A device RAPT hasn't given one, and a page that isn't a device's.
    const alertFor = async (text: string) => {
      await runBookmarklet(
        vi.fn(async () => ({ text: async () => text })),
        { href: 'https://brew.rapt.io/devices/1' },
        promptStub,
        alertStub,
      );
      return alertStub.mock.lastCall![0] as string;
    };
    expect(await alertFor(html.replace(`\\"${ctlThing}\\"`, 'null'))).toContain('Update its firmware');
    expect(await alertFor('<h1>Dashboard</h1>')).toContain('Open a device page');
  });
});
