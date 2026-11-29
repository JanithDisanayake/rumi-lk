'use strict';
/**
 * Fixed replies for Kavi-grounded answers, per chat language. English is the
 * fallback for any language without an entry (same shape as
 * testpaper/testpaper-strings.js).
 */

const STRINGS = {
  en: {
    notInMaterials: "I couldn't find this in your organization's approved materials, so I can't answer it here. "
      + 'Please ask about a topic covered in your course materials, or check with your coordinator.',
    unavailable: "Your organization's materials can't be reached right now. Please try again in a few minutes.",
    suspended: "Your organization's access is paused at the moment. Please check with your coordinator.",
    overQuota: "Your organization has used this month's question allowance. Please check with your coordinator.",
    generalNote: "_General guidance — this is not from your organization's approved materials._",
  },
  si: {
    notInMaterials: 'ඔබේ ආයතනයේ අනුමත අධ්‍යයන ද්‍රව්‍ය තුළ මෙයට පිළිතුරක් හමු නොවූ නිසා මෙහිදී පිළිතුරු දිය නොහැක. '
      + 'කරුණාකර ඔබේ පාඨමාලා ද්‍රව්‍යවල ඇති මාතෘකාවක් ගැන අසන්න, නැතහොත් ඔබේ සම්බන්ධීකාරකගෙන් විමසන්න.',
    unavailable: 'ඔබේ ආයතනයේ අධ්‍යයන ද්‍රව්‍ය මේ මොහොතේ ලබාගත නොහැක. කරුණාකර මිනිත්තු කිහිපයකින් නැවත උත්සාහ කරන්න.',
    suspended: 'ඔබේ ආයතනයේ ප්‍රවේශය මේ මොහොතේ නවතා ඇත. කරුණාකර ඔබේ සම්බන්ධීකාරකගෙන් විමසන්න.',
    overQuota: 'ඔබේ ආයතනය මෙම මාසයේ ප්‍රශ්න සීමාව භාවිත කර අවසන්. කරුණාකර ඔබේ සම්බන්ධීකාරකගෙන් විමසන්න.',
    generalNote: '_සාමාන්‍ය මඟපෙන්වීමකි — මෙය ඔබේ ආයතනයේ අනුමත අධ්‍යයන ද්‍රව්‍යවලින් නොවේ._',
  },
  ta: {
    notInMaterials: 'உங்கள் நிறுவனத்தின் அங்கீகரிக்கப்பட்ட பாடப் பொருட்களில் இதற்கான பதில் கிடைக்கவில்லை, எனவே இங்கே பதிலளிக்க முடியாது. '
      + 'உங்கள் பாடநெறிப் பொருட்களில் உள்ள ஒரு தலைப்பைப் பற்றிக் கேளுங்கள், அல்லது உங்கள் ஒருங்கிணைப்பாளரிடம் கேளுங்கள்.',
    unavailable: 'உங்கள் நிறுவனத்தின் பாடப் பொருட்களை இப்போது அணுக முடியவில்லை. சில நிமிடங்களில் மீண்டும் முயற்சிக்கவும்.',
    suspended: 'உங்கள் நிறுவனத்தின் அணுகல் தற்போது நிறுத்தப்பட்டுள்ளது. உங்கள் ஒருங்கிணைப்பாளரிடம் கேளுங்கள்.',
    overQuota: 'உங்கள் நிறுவனம் இந்த மாதத்திற்கான கேள்வி வரம்பைப் பயன்படுத்திவிட்டது. உங்கள் ஒருங்கிணைப்பாளரிடம் கேளுங்கள்.',
    generalNote: '_பொது வழிகாட்டல் — இது உங்கள் நிறுவனத்தின் அங்கீகரிக்கப்பட்ட பாடப் பொருட்களிலிருந்து அல்ல._',
  },
  ur: {
    notInMaterials: 'یہ بات آپ کے ادارے کے منظور شدہ مواد میں نہیں ملی، اس لیے یہاں اس کا جواب نہیں دیا جا سکتا۔ '
      + 'براہِ کرم اپنے کورس کے مواد میں شامل کسی موضوع کے بارے میں پوچھیں، یا اپنے کوآرڈینیٹر سے رابطہ کریں۔',
    unavailable: 'ابھی آپ کے ادارے کا مواد دستیاب نہیں۔ براہِ کرم چند منٹ بعد دوبارہ کوشش کریں۔',
    suspended: 'آپ کے ادارے کی رسائی فی الحال معطل ہے۔ براہِ کرم اپنے کوآرڈینیٹر سے رابطہ کریں۔',
    overQuota: 'آپ کے ادارے نے اس مہینے کے سوالات کی حد پوری کر لی ہے۔ براہِ کرم اپنے کوآرڈینیٹر سے رابطہ کریں۔',
    generalNote: '_عمومی رہنمائی — یہ آپ کے ادارے کے منظور شدہ مواد سے نہیں ہے۔_',
  },
};

function _base(language) {
  return String(language || 'en').split(/[-_]/)[0].toLowerCase();
}

/** One reply in this chat language (English when it has no entry). */
function t(key, language = 'en') {
  const table = STRINGS[language] || STRINGS[_base(language)] || STRINGS.en;
  return table[key] !== undefined ? table[key] : STRINGS.en[key];
}

module.exports = { t, STRINGS };
