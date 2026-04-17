import { getFileText } from '../../../../../utils.js';
import { extStates } from '../core/state.js';
import { defaultSettings, defaultApiPreset, defaultSet } from '../core/constants.js';
import { updateOrInsert } from '../utils/dataUtils.js';

import { ApiService } from './ApiService.js';
import { MainUI } from '../ui/MainUI.js';
import { SettingsUI } from '../ui/SettingsUI.js';

const { uuidv4, saveSettingsDebounced, extensionSettings } = SillyTavern.getContext();

const REQUIRED_API_PRESETS = ['big', 'medium', 'small'];

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeName(value, fallbackName = 'Default') {
    const name = String(value ?? '').trim();
    return name || fallbackName;
}

function isBlockLikeObject(value) {
    if (!isPlainObject(value) || !value.name) {
        return false;
    }

    return [
        'id',
        'block_type',
        'template',
        'prompt',
        'context',
        'script',
        'updater_name',
    ].some(key => key in value);
}

function isValidSetObject(value) {
    return isPlainObject(value)
        && typeof value.name === 'string'
        && value.name.trim() !== ''
        && Array.isArray(value.global_blocks);
}

export const SettingsService = {
    /**
     * Validates and migrates settings if necessary.
     */
    checkSettings() {
        const extBlocksSettings = extensionSettings.ExtBlocks;

        let settingsFixed = false;

        if (!Array.isArray(extBlocksSettings.sets)) {
            extBlocksSettings.sets = [];
            settingsFixed = true;
        }

        const normalizedSets = [];
        for (const [index, setObject] of extBlocksSettings.sets.entries()) {
            if (isValidSetObject(setObject)) {
                setObject.name = normalizeName(setObject.name, `Preset ${index + 1}`);
                normalizedSets.push(setObject);
                continue;
            }

            if (isBlockLikeObject(setObject)) {
                const recoveredBlock = { ...setObject };
                delete recoveredBlock.global_blocks;
                normalizedSets.push({
                    name: normalizeName(setObject.name, `Recovered ${index + 1}`),
                    global_blocks: [recoveredBlock],
                });
                settingsFixed = true;
                continue;
            }

            settingsFixed = true;
        }

        if (normalizedSets.length === 0) {
            normalizedSets.push(this.getDefaultSet());
            settingsFixed = true;
        }

        extBlocksSettings.sets = normalizedSets;

        let activeSetIndex = Number.isInteger(extBlocksSettings.active_set_idx)
            ? extBlocksSettings.active_set_idx
            : -1;

        if (activeSetIndex < 0 || activeSetIndex >= extBlocksSettings.sets.length) {
            activeSetIndex = extBlocksSettings.sets.findIndex(set => set.name === extBlocksSettings.active_set);
            settingsFixed = true;
        }

        if (activeSetIndex < 0) {
            activeSetIndex = 0;
            settingsFixed = true;
        }

        const activeSet = extBlocksSettings.sets[activeSetIndex];
        if (extBlocksSettings.active_set_idx !== activeSetIndex || extBlocksSettings.active_set !== activeSet.name) {
            extBlocksSettings.active_set_idx = activeSetIndex;
            extBlocksSettings.active_set = activeSet.name;
            settingsFixed = true;
        }

        if (!isPlainObject(extBlocksSettings.api_presets)) {
            const oldPreset = { ...defaultApiPreset };
            if (extBlocksSettings.proxy_preset) {
                oldPreset.proxy_preset = extBlocksSettings.proxy_preset;
                oldPreset.stream = extBlocksSettings.stream;
                const set = extBlocksSettings.sets[extBlocksSettings.active_set_idx];
                if (set) {
                    oldPreset.chat_completion_source = set.chat_completion_source;
                    oldPreset.model = set.model;
                    oldPreset.temperature = set.temperature;
                    oldPreset.confirmation_jb = set.confirmation_jb;
                }
            }

            extBlocksSettings.api_presets = {
                'big': { ...oldPreset },
                'medium': { ...oldPreset },
                'small': { ...oldPreset },
            };
            extBlocksSettings.active_api_preset = 'big';
            settingsFixed = true;
        }

        if (!REQUIRED_API_PRESETS.includes(extBlocksSettings.active_api_preset)) {
            extBlocksSettings.active_api_preset = 'big';
            settingsFixed = true;
        }

        for (const presetName of REQUIRED_API_PRESETS) {
            if (!isPlainObject(extBlocksSettings.api_presets[presetName])) {
                extBlocksSettings.api_presets[presetName] = { ...defaultApiPreset };
                settingsFixed = true;
            }
        }

        let migration_done = false;
        for (const presetName in extBlocksSettings.api_presets) {
            const preset = extBlocksSettings.api_presets[presetName];
            if ('chat_completion_source' in preset || 'proxy_preset' in preset || 'model' in preset) {
                const defaultProfile = extensionSettings.connectionManager.profiles[0];
                if (defaultProfile) {
                    preset.connection_profile = defaultProfile.name;
                    migration_done = true;
                } else {
                    toastr.error(`[ExtBlocks] Could not migrate API preset "${presetName}". No Connection Profiles found.`);
                }
                delete preset.chat_completion_source;
                delete preset.proxy_preset;
                delete preset.model;
            }

            preset.top_p = preset.top_p ?? defaultApiPreset.top_p;
            preset.max_tokens = preset.max_tokens ?? defaultApiPreset.max_tokens;
            preset.reasoning_effort = preset.reasoning_effort ?? defaultApiPreset.reasoning_effort;
        }

        if (settingsFixed) {
            toastr.warning(`[ExtBlocks] Invalid or outdated settings were repaired.`);
        }

        if (migration_done) {
            toastr.warning(`[ExtBlocks] API presets have been migrated to use Connection Profiles. Please review your settings.`);
        }
        saveSettingsDebounced();
    },

    /**
     * Loads settings into the extension state.
     */
    async loadSettings() {
        if (!extensionSettings.ExtBlocks) {
            extensionSettings.ExtBlocks = deepClone(defaultSettings);
        }
        this.checkSettings();
        await this.refreshSettings();
    },

    /**
     * Refreshes the local state from extensionSettings.
     */
    async refreshSettings() {
        extStates.ExtBlocks_settings = extensionSettings.ExtBlocks;
        extStates.current_set = extStates.ExtBlocks_settings.sets[extStates.ExtBlocks_settings.active_set_idx];
        extStates.api_preset = extStates.ExtBlocks_settings.api_presets[extStates.ExtBlocks_settings.active_api_preset];
        extStates.connection_profile = extensionSettings.connectionManager.profiles.find(p => p.name === extStates.api_preset.connection_profile) ?? extensionSettings.connectionManager.profiles[0];

        if (!extStates.connection_profile) {
            this.createDefaultConnectionProfile();
            extStates.connection_profile = extensionSettings.connectionManager.profiles[0];
            saveSettingsDebounced();
        }
    },

    /**
     * Creates a default connection profile if none exists.
     */
    createDefaultConnectionProfile() {
        const profile = {
            id: uuidv4(),
            name: '[ExtBlocks] Default',
            mode: 'cc',
            api: 'openai',
            model: 'gpt-5.2'
        };
        extensionSettings.connectionManager.profiles.push(profile);
        extensionSettings.connectionManager.selectedProfile = profile.id;
    },

    /**
     * Returns a copy of the default set.
     */
    getDefaultSet() {
        return deepClone(defaultSet);
    },

    /**
     * Validates and normalizes an imported preset.
     * @param {Object} setObject
     * @returns {Object|null}
     */
    normalizeImportedSet(setObject) {
        if (!isValidSetObject(setObject)) {
            return null;
        }

        setObject.name = normalizeName(setObject.name);
        return setObject;
    },

    /**
     * Changes the active set.
     * @param {number} idx
     */
    async changeSet(idx) {
        const sets = extensionSettings.ExtBlocks.sets;
        if (!Number.isInteger(idx) || idx < 0 || idx >= sets.length) {
            toastr.error('Could not change ExtBlocks preset: Invalid preset selection.');
            return;
        }

        if (!isValidSetObject(sets[idx])) {
            this.checkSettings();
            if (!isValidSetObject(extensionSettings.ExtBlocks.sets[idx])) {
                toastr.error('Could not change ExtBlocks preset: Invalid preset format.');
                return;
            }
        }

        const set_name = extensionSettings.ExtBlocks.sets[idx].name;
        extensionSettings.ExtBlocks.active_set = set_name;
        extensionSettings.ExtBlocks.active_set_idx = idx;
        await this.refreshSettings();
        saveSettingsDebounced();

        await ApiService.loadAPI();
        await MainUI.loadBlocks();
        SettingsUI.refreshSetList();
    },

    /**
     * Imports a set from a JSON object.
     * @param {Object} setObject
     * @returns {boolean}
     */
    importSetFromObject(setObject) {
        const normalizedSet = this.normalizeImportedSet(setObject);
        if (!normalizedSet) {
            toastr.error('Could not import ExtBlocks preset: Invalid preset format.');
            return false;
        }

        updateOrInsert(extensionSettings.ExtBlocks.sets, normalizedSet);
        saveSettingsDebounced();
        return true;
    },

    /**
     * Imports a set from a file.
     * @param {File} file
     */
    async importSet(file) {
        if (!file) {
            toastr.error('No file provided.');
            return;
        }

        try {
            const fileText = await getFileText(file);
            const extSet = JSON.parse(fileText);
            const normalizedSet = this.normalizeImportedSet(extSet);
            if (!normalizedSet) {
                throw new Error('Invalid ExtBlocks preset format.');
            }

            const set_idx = updateOrInsert(extensionSettings.ExtBlocks.sets, normalizedSet);
            await this.changeSet(set_idx);
            toastr.success(`ExtBlocks set "${normalizedSet.name}" imported.`);
        } catch (error) {
            console.error(error);
            toastr.error('Invalid ExtBlocks preset file. Use "Preset blocks > Import" to import a block JSON.');
        }
    }
};
