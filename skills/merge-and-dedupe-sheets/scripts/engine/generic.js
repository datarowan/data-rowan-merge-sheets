// Values that many rows can share without being the same thing. Pure logic, no network.
import { fold, normalizeCompany, similarity } from './lib.js';

const set = (s) => new Set(s.split('|'));
const NO_VALUE = set('[object object]|not found|not listed|not set|not given|no data|no name|no address|no company|none provided|none given|no email provided|no phone provided|no website available|'
    + 'keine angabe|k.a.|sin datos|sin nombre|no disponible|non disponible|non renseigne|non specificato|nao informado|无|無|なし|없음|нет|нет данных|не указано|لا يوجد');
const NO_COMPANY = set('self employed|selfemployed|self|freelance|freelancer|freelancing|independent|independent contractor|independent consultant|confidential|private|stealth|stealth mode|stealth startup|'
    + 'stealth mode startup|retired|unemployed|student|various|individual|selbststandig|freiberufler|autonomo|independiente|independant');
const NO_MAILBOX = set('none|na|n/a|noemail|no-email|no_email|no.email|nomail|noreply|no-reply|no_reply|donotreply|do-not-reply|unknown|null|undefined|notprovided|not-provided|notavailable|youremail|your-email');
const SAMPLE_MAIL = set('test@test.com|test@example.com|example@example.com|email@example.com|email@email.com|email@domain.com|name@domain.com|user@domain.com|name@example.com|user@example.com|your@email.com|a@a.com');
const SHARED_MAILBOX = set('info|sales|contact|contactus|contact-us|support|help|helpdesk|office|admin|administrator|hello|hi|mail|email|enquiries|enquiry|inquiries|inquiry|billing|accounts|accounting|invoices|hr|jobs|careers|'
    + 'marketing|press|media|team|service|services|customerservice|customercare|webmaster|postmaster|reception|frontdesk|bookings|booking|reservations|orders|shop|store|general|kontakt|buero|verkauf|contacto|ventas|contato|vendas|commercial|accueil|bonjour|contatti|biuro|post');
const FREE_MAIL = set('gmail.com|googlemail.com|yahoo.com|hotmail.com|outlook.com|live.com|msn.com|icloud.com|me.com|aol.com|gmx.de|gmx.net|web.de|proton.me|protonmail.com|mail.ru|yandex.ru|qq.com|163.com');
const PLATFORM = set('facebook.com|fb.com|fb.me|instagram.com|linkedin.com|twitter.com|x.com|youtube.com|youtu.be|tiktok.com|pinterest.com|threads.net|vk.com|t.me|wa.me|api.whatsapp.com|linktr.ee|beacons.ai|about.me|bio.link|'
    + 'sites.google.com|google.com|maps.google.com|maps.app.goo.gl|goo.gl|docs.google.com|drive.google.com|forms.gle|bit.ly|tinyurl.com|calendly.com|yelp.com|tripadvisor.com|yellowpages.com|etsy.com|medium.com|github.com|'
    + 'wixsite.com|wix.com|wordpress.com|blogspot.com|weebly.com|squarespace.com|godaddysites.com|myshopify.com|square.site|business.site|notion.site');
const SAMPLE_PHONE = /^\+?(?:1?1234567|12345678|123456789|1?1234567890|0123456789|0987654321|9876543210)$|^\+\d{1,3}?([019])\1{6,}$/;

const hostOf = (n) => n.split(/[/?#]/)[0].replace(/^m\./, '');
export const isPlatform = (n) => PLATFORM.has(hostOf(n));

/**
 * How well a normalised value identifies a row:
 * "none": it says that there is no value. "weak": it needs another identifying field.
 * "sameName": a platform or mail provider, which only counts when the names agree.
 * "shared": a switchboard or a mailbox such as info@, which does not count when the names clearly differ. "": fine.
 */
export function judge(type, norm, raw, isPlaceholder) {
    const s = fold(raw);
    if (NO_VALUE.has(s) || /^[\p{P}\s]+$/u.test(s)) return 'none';
    if (type === 'company') return NO_COMPANY.has(normalizeCompany(raw)) ? 'weak' : '';
    if (type === 'text') return s === 'true' || s === 'false' ? 'weak' : '';
    if (type === 'phone') {
        const digits = norm.replace(/x\d+$/, '').replace(/\D/g, '');
        if (!digits || (digits.length < 6 && !/\p{L}/u.test(norm)) || SAMPLE_PHONE.test(norm)) return 'none';
        return 'shared';
    }
    if (type === 'email') {
        const [, local, domain] = norm.match(/^([^@]*)@([^@]*)$/) ?? [];
        if (local === undefined) return norm.includes('@') || (norm.length >= 16 && /\d/.test(norm)) ? '' : 'none'; // several addresses, or a hash
        if (!local || !domain.includes('.') || NO_MAILBOX.has(local) || SAMPLE_MAIL.has(norm)) return 'none';
        return SHARED_MAILBOX.has(local) ? 'shared' : '';
    }
    // Links and domains.
    const bare = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/+$/, '');
    if (!bare || isPlaceholder(bare) || /^(javascript|data|about):/.test(s) || !/[./\d]/.test(bare)) return 'none';
    if (FREE_MAIL.has(norm)) return 'sameName';
    if (isPlatform(norm) && /^[^/?#]*(\/(in|company|pages|profile\.php|groups|view|site|channel|c|user|watch|maps|home|login|share|sharer\.php|send|search))?$/.test(norm)) return 'sameName';
    return '';
}

// ---------- Names in the rest of the row ----------
const words = (s) => s.trim().split(/\s+/).join('|');
const COMPANY = new RegExp(`^(?:${words(`firma firmenname unternehmen unternehmensname entreprise nomentreprise societe nomsociete raisonsociale empresa nombreempresa nomeempresa razonsocial razaosocial
    azienda nomeazienda ditta ragionesociale bedrijf bedrijfsnaam foretag foretagsnamn virksomhed virksomhedsnavn nazwafirmy 公司 公司名称 会社 会社名 회사 회사명 компания организация الشركة`)})$`);
/** Columns that hold the name of the person in the row. */
const PERSON = new RegExp(`^(?:${words(`first last given forename forenames firstlast lastfirst firstandlastname namefirst namelast middlename
    vorname vornamen nachname familienname zuname vornamenachname nachnamevorname vorundnachname vollername vollstandigername kundenname kontaktname
    nom prenom prenoms nomcomplet nomprenom nometprenom prenomnom prenometnom nomfamille nomclient nomcontact
    nombre nombres apellido apellidos primerapellido segundoapellido nombrecompleto nombreapellido nombreapellidos nombreyapellido nombreyapellidos nombrecliente nombrecontacto
    nome cognome nomecognome nomeecognome nominativo nomecompleto nomecliente nomecontatto nomecontato sobrenome apelido
    naam voornaam achternaam volledigenaam klantnaam contactnaam namn fornamn efternamn navn fornavn efternavn etternavn imie nazwisko imieinazwisko
    姓名 名字 姓 名 名前 氏名 お名前 이름 성명 имя фамилия фио الاسم`)})$`);
const PEOPLE = words(`contact pointofcontact contactperson person individual employee staff staffmember worker teammember member attendee participant guest visitor patient student pupil applicant candidate subscriber recipient passenger
    donor volunteer tenant resident delegate speaker buyer purchaser customer client lead prospect cardholder accountholder policyholder beneficiary signatory
    ansprechpartner ansprechpartnerin ansprechperson kontakt kontaktperson mitarbeiter mitarbeiterin kunde kundin teilnehmer teilnehmerin gast bewerber bewerberin mitglied schuler mieter
    interlocuteur personne personnecontact employe salarie participante invite membre eleve etudiant candidat locataire titulaire destinataire
    contacto personacontacto persona empleado cliente invitado asistente miembro paciente estudiante alumno candidato titular huesped destinatario
    contatto referente dipendente partecipante ospite membro paziente studente intestatario contato pessoa funcionario convidado aluno
    contactpersoon medewerker werknemer klant deelnemer lid 联系人 担当者 담당자`);
/** Columns that often hold another person's name, or a state such as "Member: Gold". They count when the row has no name of its own. */
const ROLE = new RegExp(`^(?:primary|main|key|secondary|emergency)?(?:${PEOPLE})(?:full|first|last)?(?:name)?$`);
/** In many lists this is the sales person, not the person in the row. */
const OWNER = new RegExp(`^(?:account|lead|contact|deal|business|company|store|shop)?(?:${words(`owner proprietor manager rep salesrep salesperson representative agent director founder ceo
    inhaber inhaberin eigentumer eigentumerin proprietaire gerant propietario dueno proprietario titolare eigenaar`)})(?:name)?$`);
const NOT_A_PERSON = /city|town|country|state|region|county|province|address|street|location|area|venue|note|comment|description|status|type|category|industry|sector|segment|job|role|position|profession|occupation|department|division|team|source|campaign|tag|product|item|service|brand|model|event|course|school|language|currency|plan|priority|stage|group|colou?r|sheet|file|ville|pays|adresse|stadt|ort|land|strasse|beruf|abteilung|bemerkung|ciudad|pais|direccion|calle|citta|indirizzo|cidade|endereco|stad|straat/;

const FILLER = /\b(?:de la|de|du|des|del|della|do|da|of|the|der|van)\b/g;
const kinds = new Map();
/** "company", "name", "role", "owner" or "title" for a column that holds a name, else "". "sure" columns need no check of the value. */
function nameKind(field) {
    let k = kinds.get(field);
    if (k === undefined) {
        const latin = field.replace(/[^a-z]/gi, '').toLowerCase();
        const f = field.length > 60 ? '' : fold(field.replace(/([\p{Ll}])(\p{Lu})/gu, '$1 $2')).replace(/[^\p{L}]+/gu, ' ').replace(FILLER, ' ').replace(/ /g, '');
        k = /^(company|business|organi[sz]ation|employer|account|store|shop|place)(name)?$/.test(latin) ? { kind: 'company', sure: true }
            : /^(full|contact|person|first|last|given|family|sur|customer|client|lead)?name$/.test(latin) ? { kind: 'name', sure: true }
                : latin === 'title' ? { kind: 'title', sure: true }
                    : COMPANY.test(f) ? { kind: 'company' } : PERSON.test(f) ? { kind: 'name' } : ROLE.test(f) ? { kind: 'role', named: /(name|person|persoon)$/.test(f) } : OWNER.test(f) ? { kind: 'owner' } : null;
        if (kinds.size < 10_000) kinds.set(field, k);
    }
    return k;
}
/** Letters, spaces and a few marks: "Ana Diaz", "O'Neil, J." and "山田", but not "A-17", "yes" or an address. */
const nameLike = (v) => v.length <= 60 && /^[\p{L}\p{M}][\p{L}\p{M}\s.,'’-]*$/u.test(v.trim()) && v.trim().split(/\s+/).length <= 6 && !/^(yes|no|y|n|ja|nein|oui|non|si|sim|nao|true|false)$/.test(fold(v));
const severalWords = (v) => /[\p{L}.]\s+\p{L}/u.test(v) || /[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}]{2}/u.test(v);

/**
 * Names of people and companies in a row: [[field, normalised name]]. A role such as "Contact" counts only when the row has no
 * name of its own; an owner or a title only when there is no other name at all. With "all", for warnings, a company does not hide them.
 */
export function namesOf(row, isMissing, all = false) {
    const out = [];
    const more = { role: [], owner: [], title: [] };
    let person = false;
    for (const field of Object.keys(row)) {
        const k = nameKind(field);
        const v = row[field];
        if (!k || typeof v !== 'string' || isMissing(v)) continue;
        if (!k.sure && k.kind !== 'company' && !nameLike(v)) continue;
        if ((k.kind === 'role' && !k.named) || k.kind === 'owner') if (!severalWords(v)) continue;
        const n = normalizeCompany(v);
        if (!n || NO_VALUE.has(fold(v)) || NO_COMPANY.has(n)) continue;
        if (k.kind === 'name') person = true;
        (more[k.kind] ?? out).push([field, n]);
    }
    if (all) return person ? out : [...out, ...more.role, ...more.owner];
    if (!person) out.push(...more.role);
    if (!out.length) out.push(...more.owner);
    return out.length ? out : more.title.slice(-1);
}
/** The names as versions before December 26, 2026 saw them. Only for histories that those versions wrote. */
export function oldNamesOf(row, isMissing) {
    const out = [];
    let title = null;
    for (const field of Object.keys(row)) {
        const k = nameKind(field);
        const v = row[field];
        if (!k?.sure || typeof v !== 'string' || isMissing(v)) continue;
        const n = normalizeCompany(v);
        if (!n || NO_VALUE.has(fold(v)) || NO_COMPANY.has(n)) continue;
        if (k.kind === 'title') title = [field, n]; else out.push([field, n]);
    }
    return out.length || !title ? out : [title];
}
/** Do both rows have different values that look like people in a column whose name does not say what it holds? */
export function looksLikeOtherPerson(field, a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || NOT_A_PERSON.test(fold(field))) return false;
    const full = (v) => nameLike(v) && /^(?:\p{Lu}[\p{L}\p{M}'’.-]*,?\s+){1,3}\p{Lu}[\p{L}\p{M}'’.-]*$/u.test(v.trim());
    return full(a) && full(b) && !sameName(normalizeCompany(a), normalizeCompany(b));
}
const fits = (short, long) => short.every((w) => long.some((x) => x === w || (w.length === 1 && x.startsWith(w)) || (x.length === 1 && w.startsWith(x))));
function sameName(a, b) {
    if (a === b || a.replace(/ /g, '') === b.replace(/ /g, '')) return true;
    const [x, y] = [a.split(' '), b.split(' ')];
    const initials = (w) => (w.length > 2 ? w.map((c) => c[0]).join('') : null);
    if (a === initials(y) || b === initials(x)) return true; // IBT is International Business Tools
    return (x.length <= y.length ? fits(x, y) : fits(y, x)) || similarity(a, b, 0.85) >= 0.85;
}
/** -1: a name clearly differs. 1: a name agrees. 0: there is nothing to compare. */
export function compareNames(a, b) {
    let agree = 0;
    for (const [field, x] of a) {
        const other = b.find(([f]) => f === field);
        if (!other) continue;
        if (!sameName(x, other[1])) return -1;
        agree = 1;
    }
    return agree;
}

/** The rows that share one key, split by name. Each part holds rows whose names do not contradict each other. */
export class NameGroups {
    parts = [];
    bySignature = new Map();
    /** Returns the part that the row belongs to, or null. */
    find(names, strict) {
        const known = this.bySignature.get(JSON.stringify(names));
        if (known && (!strict || names.length)) return known;
        const fit = this.parts.filter((p) => { const r = p.names.map((n) => compareNames(names, n)); return !r.includes(-1) && (!strict || r.includes(1)); });
        if (fit.length < 2) return fit[0] ?? null;
        const agree = fit.filter((p) => p.names.some((n) => compareNames(names, n) === 1));
        return agree.length === 1 ? agree[0] : null; // it could belong to several, so it is left alone
    }
    add(names, row, part = null) {
        const p = part ?? { row, names: [] };
        // After 30 names only equal names are found, which keeps a number that thousands of rows share fast.
        if (!part && this.parts.length < 30) this.parts.push(p);
        const s = JSON.stringify(names);
        if (!this.bySignature.has(s) || !names.length) { this.bySignature.set(s, p); if (p.names.length < 50) p.names.push(names); }
        return p;
    }
}
