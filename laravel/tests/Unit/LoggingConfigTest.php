<?php

namespace Tests\Unit;

use Tests\TestCase;
use Illuminate\Support\Facades\Config;

class LoggingConfigTest extends TestCase
{
    /**
     * Test that the logging channels are correctly configured.
     *
     * @return void
     */
    public function test_logging_channels_are_configured()
    {
        $channels = Config::get('logging.channels');

        // Check error channel
        $this->assertArrayHasKey('error', $channels);
        $this->assertEquals('single', $channels['error']['driver']);
        $this->assertEquals(storage_path('logs/error.log'), $channels['error']['path']);
        $this->assertEquals('error', $channels['error']['level']);

        // Check json channel
        $this->assertArrayHasKey('json', $channels);
        $this->assertEquals('monolog', $channels['json']['driver']);
        $this->assertEquals(\Monolog\Handler\StreamHandler::class, $channels['json']['handler']);
        $this->assertEquals(\Monolog\Formatter\JsonFormatter::class, $channels['json']['formatter']);
        $this->assertEquals(storage_path('logs/laravel-json.log'), $channels['json']['handler_with']['stream']);

        // Check daily channel rotation
        $this->assertArrayHasKey('daily', $channels);
        $this->assertEquals(14, $channels['daily']['days']);

        // Check stack channel
        $this->assertArrayHasKey('stack', $channels);
        $this->assertContains('daily', $channels['stack']['channels']);
        $this->assertContains('error', $channels['stack']['channels']);
    }
}