import { getLanguage } from 'obsidian';
import en from './en';
import zhCN from './zh-cn';
import es from './es';

const localeMap: Record<string, Record<string, string>> = {
	'en': en,
	'zh': zhCN,
	'zh-TW': zhCN, // fallback to simplified chinese for now
	'es': es,
};

export function t(key: keyof typeof en, vars?: Record<string, string>): string {
	const lang = getLanguage() || 'en';
	// 支持区域前缀回退（如 zh-CN -> zh、es-MX -> es）
	const baseLang = lang.split('-')[0] || 'en';
	const dict = localeMap[lang] || localeMap[baseLang] || localeMap['en'];
	
	let text = (dict && dict[key]) || en[key] || key;
	
	if (vars) {
		for (const [k, v] of Object.entries(vars)) {
			// 使用函数式替换避免变量文本中包含 $& / $$ 时被正则误解释
			text = text.replace(new RegExp(`{{${k}}}`, 'g'), () => v);
		}
	}
	
	return text;
}
