import { fetchAllParticipants } from "../../services/admin-source.service";

const originalFetch = global.fetch;
const participant = "11111111-1111-1111-1111-111111111111";
const user = "22222222-2222-2222-2222-222222222222";
const list = `<table id="result_list"><tr><th class="field-nickname"><a href="/admin/tournaments/participant/${participant}/change/">player name</a></th><td class="field-colored_status">Bid</td><td class="field-bid_size">40,92</td></tr></table>`;
const detail = `<input name="qualify_rating" value="6500"><a href="/admin/users/user/${user}/change/">user</a>`;
const userDetail = '<input name="rating" value="6500"><input name="preferred_roles" value="MIDLANER" checked><input name="eos_account" value="test.pcash">';

afterEach(() => { global.fetch = originalFetch; });

test("transient detail failures are retried rather than imported as zero MMR", async () => {
  let participantAttempts = 0;
  global.fetch = jest.fn(async (url) => {
    const path = String(url);
    if (path.includes("participant/?")) return new Response(list);
    if (path.includes(`/participant/${participant}/`)) {
      participantAttempts++;
      return participantAttempts < 3 ? new Response("unavailable", { status: 502 }) : new Response(detail);
    }
    return new Response(userDetail);
  }) as typeof fetch;
  const result = await fetchAllParticipants("35");
  expect(participantAttempts).toBe(3);
  expect(result[0]).toMatchObject({ nick: "player name", mmr: 6500, mainRole: 2, wallet: "test.pcash", bidSize: 40.92 });
});

test("persistent detail failure aborts the import instead of producing empty player data", async () => {
  global.fetch = jest.fn(async url => String(url).includes("participant/?")
    ? new Response(list) : new Response("unavailable", { status: 502 })) as typeof fetch;
  await expect(fetchAllParticipants("35")).rejects.toThrow("HTTP 502");
});

test("unselected role options cannot silently become a default Carry role", async () => {
  global.fetch = jest.fn(async url => {
    const path = String(url);
    return new Response(path.includes("participant/?") ? list
      : path.includes(`/participant/${participant}/`) ? detail
      : '<input name="rating" value="6500"><select name="preferred_roles"><option value="CARRY">Carry</option><option value="MIDLANER">Mid</option></select>');
  }) as typeof fetch;
  await expect(fetchAllParticipants("35")).rejects.toThrow("не подтверждены MMR или роль");
});

test("checked admin roles populate both primary and flex positions", async () => {
  global.fetch = jest.fn(async url => {
    const path = String(url);
    return new Response(path.includes("participant/?") ? list
      : path.includes(`/participant/${participant}/`) ? detail
      : '<input name="rating" value="6500"><input name="preferred_roles" value="CARRY"><input name="preferred_roles" value="HARD_SUPPORT" id="primary" checked><input checked id="flex" value="SOFT_SUPPORT" name="preferred_roles">');
  }) as typeof fetch;
  await expect(fetchAllParticipants("35")).resolves.toMatchObject([
    { mainRole: 5, flexRole: 4 },
  ]);
});

test("reads both roles from the labeled SportPoPro read-only profile field", async () => {
  global.fetch = jest.fn(async url => {
    const path = String(url);
    return new Response(path.includes("participant/?") ? list
      : path.includes(`/participant/${participant}/`) ? detail
      : '<input name="rating" type="number" value="4847"><div class="field-line"><div><label class="font-semibold">Предпочитаемые роли</label></div><div class="grow relative"><div class="readonly break-words max-w-2xl">CARRY, SOFT_SUPPORT</div></div></div>');
  }) as typeof fetch;
  await expect(fetchAllParticipants("36")).resolves.toMatchObject([
    { mmr: 4847, mainRole: 1, flexRole: 4 },
  ]);
});

test("a 502 from a team card is retried, then member IDs resolve through the participant list", async () => {
  const source = await import("../../services/admin-source.service");
  const attempts = jest.fn()
    .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
    .mockResolvedValueOnce(new Response(
      '<input type="hidden" name="qualification_participants-0-id" value="' + participant + '">',
    ));
  global.fetch = attempts as typeof fetch;
  await expect(source.fetchTeamMemberNicks("team-1", new Map([[participant, "player name"]])))
    .resolves.toEqual(["player name"]);
  expect(attempts).toHaveBeenCalledTimes(2);
});
