import { isByokAutoModel, isGoogleModel, isOllamaModel, isOpenAIModel, isOpenRouterModel } from '../../background/models/model-routing.js';
import { DEFAULT_PROVIDERS } from '../../background/models/models-config.js';
import { getAllProviderStorageMap } from '../../background/core/key-cleanup.js';
import { getProviderConfigForModel } from '../../background/models/provider-registry.js';
import { isValidOllamaHost } from '../../background/ai/providers/ollama.js';

function hasSavedCredential(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function hasAnyConfiguredByokProvider(storage) {
    const storageObj = storage && typeof storage === 'object' ? storage : {};
    const hasExplicitProviders = Boolean(storageObj.enabledProviders && typeof storageObj.enabledProviders === 'object');
    const enabledProviders = hasExplicitProviders
        ? { ...DEFAULT_PROVIDERS, ...storageObj.enabledProviders }
        : null;
    const isProviderEnabled = (providerId) => (enabledProviders ? enabledProviders[providerId] === true : true);
    const storageMap = getAllProviderStorageMap();

    return Object.entries(storageMap).some(([providerId, storageKey]) => {
        if (!isProviderEnabled(providerId)) return false;
        const rawValue = storageObj[storageKey];
        if (!hasSavedCredential(rawValue)) return false;
        if (providerId === 'ollama') {
            return isValidOllamaHost(rawValue.trim()).valid;
        }
        return true;
    });
}

function getMissingConfigMessage(model, storage) {
    if (isByokAutoModel(model)) {
        return hasAnyConfiguredByokProvider(storage)
            ? null
            : 'Please enable a provider and add an API key in Settings';
    }

    const registryProvider = getProviderConfigForModel(model);
    if (registryProvider) {
        return storage[registryProvider.storageKey] ? null : `Please set ${registryProvider.label} API Key`;
    }

    if (isOllamaModel(model) && !storage.ollamaHost) {
        return 'Please set Ollama URL in API Keys';
    }

    if (isGoogleModel(model) && !storage.geminiKey) {
        return 'Please set Gemini API Key';
    }

    if (isOpenRouterModel(model) && !storage.openrouterKey) {
        return 'Please set OpenRouter API Key';
    }

    if (isOpenAIModel(model) && !storage.openaiKey) {
        return 'Please set OpenAI API Key';
    }

    if (!isOllamaModel(model) && !isGoogleModel(model) && !isOpenRouterModel(model) && !isOpenAIModel(model) && !storage.groqKey) {
        return 'Please set Groq API Key';
    }

    return null;
}

export { getMissingConfigMessage };
