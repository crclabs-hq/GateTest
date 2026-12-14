<?php
/**
 * Plugin Name: Clean Plug
 * Version: 1.0.0
 * Requires PHP: 8.0
 * License: GPL-2.0-or-later
 * Text Domain: cleanplug
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

require_once plugin_dir_path( __FILE__ ) . 'includes/ajax.php';

function cleanplug_save() {
	check_admin_referer( 'cleanplug_save' );
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( esc_html__( 'Forbidden', 'cleanplug' ) );
	}
	update_option( 'cleanplug_settings', sanitize_text_field( wp_unslash( $_POST['settings'] ) ) );
}

function cleanplug_assets() {
	wp_enqueue_script( 'jquery' );
	wp_enqueue_script( 'cleanplug-app', plugins_url( 'assets/js/app.js', __FILE__ ), array( 'jquery' ), '1.0.0', true );
	echo esc_html__( 'Hello', 'cleanplug' );
}

function cleanplug_show() {
	echo esc_html( wp_unslash( $_GET['q'] ) );
}
add_action( 'init', 'cleanplug_assets' );
